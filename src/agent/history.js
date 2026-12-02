import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import { NPCData } from './npc/data.js';
import settings from './settings.js';
import { dataPath } from '../utils/paths.js';

const PINNED_CONSTRAINTS_HEADER = '[Pinned Task Constraints - Preserve Verbatim]';
const PINNED_CONSTRAINTS_FOOTER = '[/Pinned Task Constraints]';
const PINNED_BLOCK_RE = /\[Pinned Task Constraints - Preserve Verbatim\][\s\S]*?\[\/Pinned Task Constraints\]\s*/g;


export class History {
    constructor(agent) {
        this.agent = agent;
        this.name = agent.name;
        // ★2026-08-07 路径统一: memory.json / histories 是运行时状态, 原来是裸 './bots/...'
        // (相对 CWD)。分发包里 CWD 与代码目录分家后靠 bootstrap 的 chdir 兜着才对, 现在显式钉死。
        this.memory_fp = dataPath('bots', this.name, 'memory.json');
        this.full_history_fp = undefined;

        mkdirSync(dataPath('bots', this.name, 'histories'), { recursive: true });

        this.turns = [];

        // Natural language memory as a summary of recent messages + previous memory
        this._summaryMemory = '';
        // Verbatim original task constraints that survive summarization & 500-char truncation
        this._pinnedConstraints = [];

        // Maximum number of messages to keep in context before saving chunk to memory
        this.max_messages = settings.max_messages;

        // Number of messages to remove from current history and save into memory
        this.summary_chunk_size = 5; 
        // chunking reduces expensive calls to promptMemSaving and appendFullHistory
        // and improves the quality of the memory summary
    }

    get memory() {
        return this._composeMemory(this._summaryMemory);
    }

    set memory(value) {
        this._summaryMemory = this._stripPinnedBlock(value == null ? '' : String(value));
    }

    pinConstraint(text) {
        const normalized = String(text == null ? '' : text).trim();
        if (!normalized) return false;
        if (!this._pinnedConstraints.includes(normalized)) {
            this._pinnedConstraints.push(normalized);
        }
        return true;
    }

    clearConstraints() {
        this._pinnedConstraints = [];
    }

    getPinnedConstraints() {
        return [...this._pinnedConstraints];
    }

    _formatPinnedBlock() {
        if (!this._pinnedConstraints.length) return '';
        const lines = this._pinnedConstraints.map((c) => `- ${c}`).join('\n');
        return `${PINNED_CONSTRAINTS_HEADER}\n${lines}\n${PINNED_CONSTRAINTS_FOOTER}`;
    }

    _stripPinnedBlock(text) {
        if (!text) return '';
        return String(text).replace(PINNED_BLOCK_RE, '').trim();
    }

    _composeMemory(summaryText) {
        const pinned = this._formatPinnedBlock();
        const summary = summaryText == null ? '' : String(summaryText);
        if (!pinned) return summary;
        if (!summary.trim()) return pinned;
        return `${pinned}\n\n${summary}`;
    }

    getHistory() { // expects an Examples object
        return JSON.parse(JSON.stringify(this.turns));
    }

    async summarizeMemories(turns) {
        console.log("Storing memories...");
        const raw = await this.agent.prompter.promptMemSaving(turns);
        let summary = this._stripPinnedBlock(raw == null ? '' : String(raw));

        if (summary.length > 500) {
            summary = summary.slice(0, 500);
            summary += '...(Memory truncated to 500 chars. Compress it more next time)';
        }

        this._summaryMemory = summary;
        console.log("Memory updated to: ", this.memory);
    }

    async appendFullHistory(to_store) {
        if (this.full_history_fp === undefined) {
            const string_timestamp = new Date().toLocaleString().replace(/[/:]/g, '-').replace(/ /g, '').replace(/,/g, '_');
            this.full_history_fp = dataPath('bots', this.name, 'histories', `${string_timestamp}.json`);
            writeFileSync(this.full_history_fp, '[]', 'utf8');
        }
        try {
            const data = readFileSync(this.full_history_fp, 'utf8');
            let full_history = JSON.parse(data);
            full_history.push(...to_store);
            writeFileSync(this.full_history_fp, JSON.stringify(full_history, null, 4), 'utf8');
        } catch (err) {
            console.error(`Error reading ${this.name}'s full history file: ${err.message}`);
        }
    }

    async add(name, content) {
        let role = 'assistant';
        if (name === 'system') {
            role = 'system';
        }
        else if (name !== this.name) {
            role = 'user';
            content = `${name}: ${content}`;
        }
        this.turns.push({role, content});

        if (this.turns.length >= this.max_messages) {
            let chunk = this.turns.splice(0, this.summary_chunk_size);
            while (this.turns.length > 0 && this.turns[0].role === 'assistant')
                chunk.push(this.turns.shift()); // remove until turns starts with system/user message

            await this.summarizeMemories(chunk);
            await this.appendFullHistory(chunk);
        }
    }

    async save() {
        try {
            // AdminMission is intentionally in-memory only — a crashed mid-mission task is DROPPED
            // (matches the "no memory / no revival" contract) instead of auto-restarting via
            // self_prompter.handleLoad. While a mission runs, self_prompter mirrors the mission text
            // in ACTIVE state; we scrub it from the persisted snapshot so restart comes up headless.
            const _mActive = !!(this.agent && this.agent._missionEnabled && this.agent.adminMission && this.agent.adminMission.isActive());
            const data = {
                memory: this._summaryMemory,
                pinned_constraints: _mActive ? [] : [...this._pinnedConstraints],
                turns: this.turns,
                self_prompting_state: _mActive ? 0 : this.agent.self_prompter.state,   // 0 === SelfPrompter STOPPED
                self_prompt: (_mActive || this.agent.self_prompter.isStopped()) ? null : this.agent.self_prompter.prompt,
                taskStart: this.agent.task.taskStartTime,
                last_sender: this.agent.last_sender
            };
            writeFileSync(this.memory_fp, JSON.stringify(data, null, 2));
            console.log('Saved memory to:', this.memory_fp);
        } catch (error) {
            console.error('Failed to save history:', error);
            throw error;
        }
    }

    load() {
        try {
            if (!existsSync(this.memory_fp)) {
                console.log('No memory file found.');
                return null;
            }
            const data = JSON.parse(readFileSync(this.memory_fp, 'utf8'));
            this._summaryMemory = this._stripPinnedBlock(data.memory || '');
            this._pinnedConstraints = Array.isArray(data.pinned_constraints)
                ? data.pinned_constraints.map((s) => String(s == null ? '' : s).trim()).filter(Boolean)
                : [];
            this.turns = data.turns || [];
            console.log('Loaded memory:', this.memory);
            return data;
        } catch (error) {
            console.error('Failed to load history:', error);
            throw error;
        }
    }

    clear() {
        this.turns = [];
        this._summaryMemory = '';
        this._pinnedConstraints = [];
    }
}