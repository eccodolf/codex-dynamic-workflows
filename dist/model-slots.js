import { ModelTurnError } from "./model-failure.js";
import { Pool } from "./util.js";
export class ModelSlots {
    ceiling;
    initial;
    models = new Map();
    constructor(ceiling, initial) {
        this.ceiling = ceiling;
        this.initial = initial;
        if (!Number.isInteger(ceiling) || ceiling < 1 || !Number.isInteger(initial) || initial < 1) {
            throw new Error("Concurrency limits must be positive integers.");
        }
    }
    limit(model) {
        return this.state(model).capacity;
    }
    run(model, task, signal) {
        const limit = this.state(model);
        return limit.pool.run(async () => {
            const reduction = limit.reduction;
            try {
                const value = await task();
                if (reduction === limit.reduction && ++limit.successes >= 4) {
                    this.resize(limit, Math.min(this.ceiling, limit.capacity + 1));
                }
                return value;
            }
            catch (error) {
                if (reduction === limit.reduction && error instanceof ModelTurnError &&
                    error.failure.category === "quota" && /rate limit|429/i.test(error.failure.message)) {
                    limit.reduction++;
                    this.resize(limit, Math.max(1, Math.floor(limit.capacity * 0.75)));
                }
                throw error;
            }
        }, signal);
    }
    state(model) {
        let limit = this.models.get(model);
        if (!limit) {
            const capacity = Math.min(this.initial, this.ceiling);
            limit = { pool: new Pool(capacity), capacity, successes: 0, reduction: 0 };
            this.models.set(model, limit);
        }
        return limit;
    }
    resize(limit, capacity) {
        limit.successes = 0;
        limit.capacity = capacity;
        limit.pool.resize(capacity);
    }
}
