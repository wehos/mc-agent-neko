import OpenAIApi from 'openai';
import { getKey, hasKey } from '../utils/keys.js';
import { strictFormat } from '../utils/text.js';
import { applyThinkingOverride, clonePlain, healThinkingParams } from './providers.js';

export class Qwen {
    static prefix = 'qwen';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params;
        let config = {};

        config.baseURL = url || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
        config.apiKey = getKey('QWEN_API_KEY');

        this.openai = new OpenAIApi(config);
    }

    async sendRequest(turns, systemMessage, stop_seq='***', opts=undefined) {
        if (opts === undefined && stop_seq && typeof stop_seq === 'object' && !Array.isArray(stop_seq)) {
            opts = stop_seq;
            stop_seq = '***';
        }
        let messages = [{'role': 'system', 'content': systemMessage}].concat(turns);

        messages = strictFormat(messages);

        const model = this.model_name || "qwen-plus";
        const thinkingOverride = opts?.thinkingOverride;
        const reqParams = thinkingOverride
            ? applyThinkingOverride(this.params, 'qwen', thinkingOverride, { model })
            : clonePlain(this.params);

        const pack = {
            model,
            messages,
            stop: stop_seq,
            ...reqParams
        };

        let res = null;
        try {
            console.log('Awaiting Qwen api response...');
            // console.log('Messages:', messages);
            let completion = await this.openai.chat.completions.create(pack);
            if (completion.choices[0].finish_reason == 'length')
                throw new Error('Context length exceeded');
            console.log('Received.');
            res = completion.choices[0].message.content;
        }
        catch (err) {
            if ((err.message == 'Context length exceeded' || err.code == 'context_length_exceeded') && turns.length > 1) {
                console.log('Context length exceeded, trying again with shorter context.');
                return await this.sendRequest(turns.slice(1), systemMessage, stop_seq, opts);
            }
            if (thinkingOverride) {
                const errMsg = String(err?.error?.message || err?.message || '');
                const errParam = String(err?.param || err?.error?.param || '');
                const isThinkingReject = Boolean(healThinkingParams(reqParams, err))
                    || (err?.status === 400 && /thinking|enable_thinking|reasoning/i.test(`${errParam} ${errMsg}`));
                if (isThinkingReject) {
                    console.warn(`⚙️ Qwen 单次思考覆盖 "${thinkingOverride}" 不被接受，已回退基础参数重试…`);
                    const { thinkingOverride: _drop, ...restOpts } = opts || {};
                    return await this.sendRequest(turns, systemMessage, stop_seq, restOpts);
                }
            } else {
                const healed = healThinkingParams(this.params, err);
                if (healed && !this._thinkingHealed) {
                    this._thinkingHealed = true;
                    this.params = healed.params;
                    console.warn(`⚙️ Qwen ${healed.note}。正在用新档位重试…`);
                    return await this.sendRequest(turns, systemMessage, stop_seq, opts);
                }
            }
            console.log(err);
            res = 'My brain disconnected, try again.';
        }
        return res;
    }

    // Why random backoff?
    // With a 30 requests/second limit on Alibaba Qwen's embedding service,
    // random backoff helps maximize bandwidth utilization.
    async embed(text) {
        const maxRetries = 5; // Maximum number of retries
        for (let retries = 0; retries < maxRetries; retries++) {
            try {
                const { data } = await this.openai.embeddings.create({
                    model: this.model_name || "text-embedding-v3",
                    input: text,
                    encoding_format: "float",
                });
                return data[0].embedding;
            } catch (err) {
                if (err.status === 429) {
                    // If a rate limit error occurs, calculate the exponential backoff with a random delay (1-5 seconds)
                    const delay = Math.pow(2, retries) * 1000 + Math.floor(Math.random() * 2000);
                    // console.log(`Rate limit hit, retrying in ${delay} ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay)); // Wait for the delay before retrying
                } else {
                    throw err;
                }
            }
        }
        // If maximum retries are reached and the request still fails, throw an error
        throw new Error('Max retries reached, request failed.');
    }

}