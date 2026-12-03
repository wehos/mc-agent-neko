const STOPPED = 0
const ACTIVE = 1
const PAUSED = 2
export class SelfPrompter {
    constructor(agent) {
        this.agent = agent;
        this.state = STOPPED;
        this.loop_active = false;
        this.interrupt = false;
        this.prompt = '';
        this.idle_time = 0;
        this.cooldown = 2000;
        // ★2026-07-07 owner hook: when an AdminMission drives this loop it sets `owner=this`, so the
        //   MAX_NO_COMMAND branch hands off to owner.onNoProgress() (done/impossible/continue
        //   adjudication) instead of blindly STOPPING — a mission must not silently self-terminate.
        this.owner = null;
    }

    start(prompt) {
        console.log('Self-prompting started.');
        if (!prompt) {
            if (!this.prompt)
                return 'No prompt specified. Ignoring request.';
            prompt = this.prompt;
        }
        this.state = ACTIVE;
        this.prompt = prompt;
        if (this.agent) {
            this.agent._goalBudgetReached = null;
            this.agent._goalCloseReason = null;
        }
        try { this.agent?.runtimeGuards?.resetGoal?.(prompt); } catch (_) {}
        this.startLoop();
    }

    isActive() {
        return this.state === ACTIVE;
    }

    isStopped() {
        return this.state === STOPPED;
    }

    isPaused() {
        return this.state === PAUSED;
    }

    async handleLoad(prompt, state) {
        if (state == undefined)
            state = STOPPED;
        this.state = state;
        this.prompt = prompt;
        if (state !== STOPPED && !prompt)
            throw new Error('No prompt loaded when self-prompting is active');
        if (state === ACTIVE) {
            await this.start(prompt);
        }
    }

    setPromptPaused(prompt) {
        this.prompt = prompt;
        this.state = PAUSED;
    }

    async startLoop() {
        if (this.loop_active) {
            console.warn('Self-prompt loop is already active. Ignoring request.');
            return;
        }
        console.log('starting self-prompt loop')
        this.loop_active = true;
        let no_command_count = 0;
        const MAX_NO_COMMAND = 3;
        const handleGoalTermination = async () => {
            const reason = this.agent?._goalBudgetReached || this.agent?._goalCloseReason;
            if (!reason) return false;
            this.agent._goalBudgetReached = null;
            this.agent._goalCloseReason = null;
            if (this.owner) {
                this.loop_active = false;
                this.interrupt = false;
                try { await this.owner.onNoProgress(reason); } catch (e) { console.error('onNoProgress error:', e); }
                return 'returned';
            }
            const out = `Stopping auto-prompting: ${reason}`;
            try { this.agent?.openChat?.(out); } catch (_) {}
            console.warn(out);
            this.state = STOPPED;
            return 'break';
        };
        while (!this.interrupt) {
            // ★PARK (no strike) while a supervised skill owns the body: handleMessage('system')
            //   early-returns false under supervised_skill (agent.js), so without this park each
            //   such turn burns a MAX_NO_COMMAND strike → a legit supervised skill doing the work
            //   would false-trip "give up" in ~6s. The skill's own progress IS progress.
            if (this.agent.supervised_skill) {
                await new Promise(r => setTimeout(r, this.cooldown));
                continue;
            }
            const preTerm = await handleGoalTermination();
            if (preTerm === 'returned') return;
            if (preTerm === 'break') break;

            const msg = `You are self-prompting with the goal: '${this.prompt}'. Your next response MUST contain a command with this syntax: !commandName. Respond:`;

            let used_command = await this.agent.handleMessage('system', msg, -1);
            const postTerm = await handleGoalTermination();
            if (postTerm === 'returned') return;
            if (postTerm === 'break') break;

            if (!used_command) {
                // ★DSH decisionReviewNotice 有界纠偏: 自主回合只回文字没发 !command 时，
                //   在同一目标内最多给一次结构化纠偏提示，而不是立刻计入放弃。
                const guards = this.agent?.runtimeGuards;
                if (guards && !this.interrupt) {
                    const reviewRes = guards.onAutonomousTurnNoCommand({
                        goalId: this.prompt,
                        responseText: this.agent._lastTurnResponseText || '',
                    });
                    if (reviewRes?.repairNotice && !this.interrupt) {
                        used_command = await this.agent.handleMessage('system', reviewRes.repairNotice, -1);
                        const repairTerm = await handleGoalTermination();
                        if (repairTerm === 'returned') return;
                        if (repairTerm === 'break') break;
                        if (used_command) {
                            no_command_count = 0;
                            try { guards.noopRounds?.reset?.(); guards.retryEvidence?.clearDecisionReview?.(); } catch (_) {}
                            await new Promise(r => setTimeout(r, this.cooldown));
                            continue;
                        }
                    }
                }
                no_command_count++;
                if (no_command_count >= MAX_NO_COMMAND) {
                    if (this.owner) {
                        // ★owned by an AdminMission: DON'T blindly stop. Hand off to the owner's
                        //   adjudication (done → !endGoal / impossible → !cannotComplete / continue).
                        //   Release the loop first so owner.onNoProgress() may restart it cleanly.
                        this.loop_active = false;
                        this.interrupt = false;
                        try { await this.owner.onNoProgress(); } catch (e) { console.error('onNoProgress error:', e); }
                        return;
                    }
                    let out = `Agent did not use command in the last ${MAX_NO_COMMAND} auto-prompts. Stopping auto-prompting.`;
                    this.agent.openChat(out);
                    console.warn(out);
                    this.state = STOPPED;
                    break;
                }
                // ★cooldown even on a no-command turn (was a busy-spin: the no-command branch
                //   looped with no delay, hammering the LLM when responses came back fast).
                await new Promise(r => setTimeout(r, this.cooldown));
            }
            else {
                no_command_count = 0;
                try { this.agent?.runtimeGuards?.noopRounds?.reset?.(); } catch (_) {}
                await new Promise(r => setTimeout(r, this.cooldown));
            }
        }
        console.log('self prompt loop stopped')
        this.loop_active = false;
        this.interrupt = false;
    }

    update(delta) {
        // automatically restarts loop
        if (this.state === ACTIVE && !this.loop_active && !this.interrupt) {
            if (this.agent.isIdle())
                this.idle_time += delta;
            else
                this.idle_time = 0;

            if (this.idle_time >= this.cooldown) {
                console.log('Restarting self-prompting...');
                this.startLoop();
                this.idle_time = 0;
            }
        }
        else {
            this.idle_time = 0;
        }
    }

    async stopLoop() {
        // you can call this without await if you don't need to wait for it to finish
        if (this.interrupt)
            return;
        console.log('stopping self-prompt loop')
        this.interrupt = true;
        while (this.loop_active) {
            await new Promise(r => setTimeout(r, 500));
        }
        this.interrupt = false;
    }

    async stop(stop_action=true) {
        this.interrupt = true;
        if (stop_action)
            await this.agent.actions.stop();
        this.stopLoop();
        this.state = STOPPED;
    }

    async pause() {
        this.interrupt = true;
        await this.agent.actions.stop();
        this.stopLoop();
        this.state = PAUSED;
    }

    shouldInterrupt(is_self_prompt) { // to be called from handleMessage
        return is_self_prompt && (this.state === ACTIVE || this.state === PAUSED) && this.interrupt;
    }

    handleUserPromptedCmd(is_self_prompt, is_action) {
        // if a user messages and the bot responds with an action, stop the self-prompt loop
        if (!is_self_prompt && is_action) {
            this.stopLoop();
            // this stops it from responding from the handlemessage loop and the self-prompt loop at the same time
        }
    }
}