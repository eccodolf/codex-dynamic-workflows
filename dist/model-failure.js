export function classifyModelFailure(message) {
    const lower = message.toLowerCase();
    if (/usage limit|insufficient[_ ]quota|quota exceeded|out of credits|rate limit|(?:status(?: code)? |http )429/.test(lower)) {
        return { category: "quota", message, action: "Wait for quota to renew or select an available model, then resume." };
    }
    if (/unauthorized|authentication (expired|failed|required)|invalid api key|please (sign|log) in/.test(lower)) {
        return { category: "authentication", message, action: "Check Codex authentication, then resume." };
    }
    if (/model.*(not supported|not available|not found|does not exist|not permitted)|model_not_found/.test(lower)) {
        return { category: "model_unavailable", message, action: "Select an available model in a workflow amendment." };
    }
    if (/stream disconnected|connection reset|connection refused|temporarily unavailable|econnreset|etimedout|(?:status(?: code)? |http )50[234]/.test(lower)) {
        return { category: "transient", message, action: "Check the connection and resume the remaining work." };
    }
    return undefined;
}
export class ModelTurnError extends Error {
    failure;
    constructor(failure) {
        super(failure.message);
        this.failure = failure;
        this.name = "ModelTurnError";
    }
}
