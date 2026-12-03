import OpenAIApi from 'openai';
import { getKey, hasKey } from '../utils/keys.js';
import { strictFormat } from '../utils/text.js';
import { applyThinkingOverride, clonePlain, healThinkingParams } from './providers.js';

export class OpenRouter {
    static prefix = 'openrouter';
    // ★2026-08-07: 补上 params 形参。此前构造函数根本不收 params，profile 里写的
    //   温度/max_tokens/关思考开关全被静默丢弃，用户以为生效了其实没有。
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params ? { ...params } : {};

        let config = {};
        config.baseURL = url || 'https://openrouter.ai/api/v1';

        const apiKey = getKey('OPENROUTER_API_KEY');
        if (!apiKey) {
            console.error('Error: OPENROUTER_API_KEY not found. Make sure it is set properly.');
        }

        // Pass the API key to OpenAI compatible Api
        config.apiKey = apiKey; 

        this.openai = new OpenAIApi(config);
    }

    async sendRequest(turns, systemMessage, stop_seq='*', opts=undefined) {
        if (opts === undefined && stop_seq && typeof stop_seq === 'object' && !Array.isArray(stop_seq)) {
            opts = stop_seq;
            stop_seq = '*';
        }
        let messages = [{ role: 'system', content: systemMessage }, ...turns];
        messages = strictFormat(messages);

        const model = this.model_name;
        const thinkingOverride = opts?.thinkingOverride;
        const reqParams = thinkingOverride
            ? applyThinkingOverride(this.params, 'openrouter', thinkingOverride, { model })
            : clonePlain(this.params);

        // Choose a valid model from openrouter.ai (for example, "openai/gpt-4o")
        const pack = {
            model,
            messages,
            stop: stop_seq,
            ...reqParams
        };

        let res = null;
        try {
            console.log('Awaiting openrouter api response...');
            let completion = await this.openai.chat.completions.create(pack);
            if (!completion?.choices?.[0]) {
                console.error('No completion or choices returned:', completion);
                return 'No response received.';
            }
            if (completion.choices[0].finish_reason === 'length') {
                throw new Error('Context length exceeded');
            }
            console.log('Received.');
            res = completion.choices[0].message.content;
        } catch (err) {
            if (thinkingOverride) {
                const errMsg = String(err?.error?.message || err?.message || '');
                const errParam = String(err?.param || err?.error?.param || '');
                const isThinkingReject = Boolean(healThinkingParams(reqParams, err))
                    || (err?.status === 400 && /thinking|enable_thinking|reasoning/i.test(`${errParam} ${errMsg}`));
                if (isThinkingReject) {
                    console.warn(`⚙️ OpenRouter 单次思考覆盖 "${thinkingOverride}" 不被接受，已回退基础参数重试…`);
                    const { thinkingOverride: _drop, ...restOpts } = opts || {};
                    return await this.sendRequest(turns, systemMessage, stop_seq, restOpts);
                }
            } else {
                const healed = healThinkingParams(this.params, err);
                if (healed && !this._thinkingHealed) {
                    this._thinkingHealed = true;
                    this.params = healed.params;
                    console.warn(`⚙️ OpenRouter ${healed.note}。正在用新档位重试…`);
                    return await this.sendRequest(turns, systemMessage, stop_seq, opts);
                }
            }
            console.error('Error while awaiting response:', err);
            // If the error indicates a context-length problem, we can slice the turns array, etc.
            res = 'My brain disconnected, try again.';
        }
        return res;
    }

    async sendVisionRequest(messages, systemMessage, imageBuffer) {
        const imageMessages = [...messages];
        imageMessages.push({
            role: "user",
            content: [
                { type: "text", text: systemMessage },
                {
                    type: "image_url",
                    image_url: {
                        url: `data:image/jpeg;base64,${imageBuffer.toString('base64')}`
                    }
                }
            ]
        });
        
        return this.sendRequest(imageMessages, systemMessage);
    }

    async embed(text) {
        throw new Error('Embeddings are not supported by Openrouter.');
    }
}