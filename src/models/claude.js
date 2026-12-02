import Anthropic from '@anthropic-ai/sdk';
import { strictFormat } from '../utils/text.js';
import { getKey } from '../utils/keys.js';
import { applyThinkingOverride, clonePlain } from './providers.js';

export class Claude {
    static prefix = 'anthropic';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params || {};

        let config = {};
        if (url)
            config.baseURL = url;
        
        config.apiKey = getKey('ANTHROPIC_API_KEY');

        this.anthropic = new Anthropic(config);
    }

    async sendRequest(turns, systemMessage, stop_seq = undefined, opts = undefined) {
        if (opts === undefined && stop_seq && typeof stop_seq === 'object' && !Array.isArray(stop_seq)) {
            opts = stop_seq;
            stop_seq = undefined;
        }
        const messages = strictFormat(turns);
        const model = this.model_name || "claude-sonnet-4-6";
        const thinkingOverride = opts?.thinkingOverride;
        const reqParams = thinkingOverride
            ? applyThinkingOverride(this.params, 'anthropic', thinkingOverride, { model, nativeSdk: true })
            : clonePlain(this.params);

        let res = null;
        try {
            console.log(`Awaiting anthropic response from ${this.model_name}...`)
            if (!reqParams.max_tokens) {
                if (reqParams.thinking?.budget_tokens) {
                    reqParams.max_tokens = reqParams.thinking.budget_tokens + 1000;
                    // max_tokens must be greater than thinking.budget_tokens
                } else {
                    reqParams.max_tokens = 4096;
                }
            }
            const resp = await this.anthropic.messages.create({
                model,
                system: systemMessage,
                messages: messages,
                ...reqParams
            });

            console.log('Received.')
            // get first content of type text
            const textContent = resp.content.find(content => content.type === 'text');
            if (textContent) {
                res = textContent.text;
            } else {
                console.warn('No text content found in the response.');
                res = 'No response from Claude.';
            }
        }
        catch (err) {
            if (err.message.includes("does not support image input")) {
                res = "Vision is only supported by certain models.";
            } else {
                res = "My brain disconnected, try again.";
            }
            console.log(err);
        }
        return res;
    }

    async sendVisionRequest(turns, systemMessage, imageBuffer) {
        const imageMessages = [...turns];
        imageMessages.push({
            role: "user",
            content: [
                {
                    type: "text",
                    text: systemMessage
                },
                {
                    type: "image",
                    source: {
                        type: "base64",
                        media_type: "image/jpeg",
                        data: imageBuffer.toString('base64')
                    }
                }
            ]
        });

        return this.sendRequest(imageMessages, systemMessage);
    }

    async embed(text) {
        throw new Error('Embeddings are not supported by Claude.');
    }
}
