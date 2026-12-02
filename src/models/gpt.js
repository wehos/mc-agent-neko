import OpenAIApi from 'openai';
import { getKey, hasKey } from '../utils/keys.js';
import { strictFormat } from '../utils/text.js';
import { applyThinkingOverride, clonePlain, healThinkingParams } from './providers.js';

export class GPT {
    static prefix = 'openai';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params;
        this.url = url; // store so that we know whether a custom URL has been set

        let config = {};
        if (url)
            config.baseURL = url;

        if (hasKey('OPENAI_ORG_ID'))
            config.organization = getKey('OPENAI_ORG_ID');

        config.apiKey = getKey('OPENAI_API_KEY');

        this.openai = new OpenAIApi(config);
    }

    async sendRequest(turns, systemMessage, stop_seq='***', opts=undefined) {
        if (opts === undefined && stop_seq && typeof stop_seq === 'object' && !Array.isArray(stop_seq)) {
            opts = stop_seq;
            stop_seq = '***';
        }
        let model = this.model_name || "gpt-5.4-mini";
        const thinkingOverride = opts?.thinkingOverride;
        const reqParams = thinkingOverride
            ? applyThinkingOverride(this.params, 'openai', thinkingOverride, {
                model,
                useChatCompletions: Boolean(this.url),
            })
            : clonePlain(this.params);

        let res = null;

        try {
            console.log('Awaiting openai api response from model', model);
            // if a custom URL is set, use chat.completions
            // because custom "OpenAI-compatible" endpoints likely do not have responses endpoint
            if (this.url) {
                let messages = [{'role': 'system', 'content': systemMessage}].concat(turns);
                messages = strictFormat(messages);
                const pack = {
                    model: model,
                    messages,
                    stop: stop_seq,
                    ...reqParams
                };
                if (model.includes('o1') || model.includes('o3') || model.includes('5')) {
                    delete pack.stop;
                }
                let completion = await this.openai.chat.completions.create(pack);
                if (completion.choices[0].finish_reason == 'length')
                    throw new Error('Context length exceeded'); 
                console.log('Received.');
                res = completion.choices[0].message.content;
            } 
            // otherwise, use responses
            else {
                let messages = strictFormat(turns);
                messages = messages.map(message => {
                    message.content += stop_seq;
                    return message;
                });
                const response = await this.openai.responses.create({
                    model: model,
                    instructions: systemMessage,
                    input: messages,
                    ...reqParams
                });
                console.log('Received.');
                res = response.output_text;
                let stop_seq_index = res.indexOf(stop_seq);
                res = stop_seq_index !== -1 ? res.slice(0, stop_seq_index) : res;
            }
        }
        catch (err) {
            if ((err.message == 'Context length exceeded' || err.code == 'context_length_exceeded') && turns.length > 1) {
                console.log('Context length exceeded, trying again with shorter context.');
                return await this.sendRequest(turns.slice(1), systemMessage, stop_seq, opts);
            } else if (err.message && err.message.includes('image_url')) {
                console.log(err);
                res = 'Vision is only supported by certain models.';
            } else {
                // ★2026-09-07: 思考档位被模型拒（OpenAI 的 reasoning.effort 档位按模型分裂,
                //   gpt-5.6-* 不吃 'minimal'、gpt-5-nano 不吃 'none'）→ 从报错里解析出它
                //   支持的档位, 就地改掉并重试一次。若本次带了单次 thinkingOverride，绝不污染 this.params。
                if (thinkingOverride) {
                    const healedOverride = healThinkingParams(reqParams, err);
                    if (healedOverride) {
                        console.warn(`⚙️ 单次思考覆盖 "${thinkingOverride}" 不被接受，已回退基础参数重试…`);
                        const { thinkingOverride: _drop, ...restOpts } = opts || {};
                        return await this.sendRequest(turns, systemMessage, stop_seq, restOpts);
                    }
                } else {
                    const healed = healThinkingParams(this.params, err);
                    if (healed && !this._thinkingHealed) {
                        this._thinkingHealed = true;
                        this.params = healed.params;
                        console.warn(`⚙️ ${healed.note}。正在用新档位重试…`);
                        return await this.sendRequest(turns, systemMessage, stop_seq, opts);
                    }
                }
                // 兜底失败时把真实原因打出来 —— 'My brain disconnected' 对排查毫无信息量,
                // 用户看到的是 bot 变傻, 而真正的 400 报文被埋在这里。
                const why = err?.error?.message || err?.message || String(err);
                console.error(`❌ LLM 调用失败（模型 ${this.model_name}）: ${why}`);
                console.log(err);
                res = 'My brain disconnected, try again.';
            }
        }
        return res;
    }

    async sendVisionRequest(messages, systemMessage, imageBuffer) {
        const imageMessages = [...messages];
        imageMessages.push({
            role: "user",
            content: [
                { type: "input_text", text: systemMessage },
                {
                    type: "input_image",
                    image_url: `data:image/jpeg;base64,${imageBuffer.toString('base64')}`
                }
            ]
        });
        
        return this.sendRequest(imageMessages, systemMessage);
    }

    async embed(text) {
        if (text.length > 8191)
            text = text.slice(0, 8191);
        const embedding = await this.openai.embeddings.create({
            model: this.model_name || "text-embedding-3-small",
            input: text,
            encoding_format: "float",
        });
        return embedding.data[0].embedding;
    }

}

const sendAudioRequest = async (text, model, voice, url) => {
    const payload = {
        model: model,
        voice: voice,
        input: text
    }

    let config = {};

    if (url)
        config.baseURL = url;

    if (hasKey('OPENAI_ORG_ID'))
        config.organization = getKey('OPENAI_ORG_ID');

    config.apiKey = getKey('OPENAI_API_KEY');

    const openai = new OpenAIApi(config);

    const mp3 = await openai.audio.speech.create(payload);
    const buffer = Buffer.from(await mp3.arrayBuffer());
    const base64 = buffer.toString("base64");
    return base64;
}

export const TTSConfig = {
    sendAudioRequest: sendAudioRequest,
    baseUrl: 'https://api.openai.com/v1',
}
