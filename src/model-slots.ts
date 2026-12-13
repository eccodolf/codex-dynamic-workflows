import { ModelTurnError } from "./model-failure.js";
import { Pool } from "./util.js";

interface ModelLimit {
  pool: Pool;
  capacity: number;
  successes: number;
  reduction: number;
}

export class ModelSlots {
  private models = new Map<string, ModelLimit>();

  constructor(private ceiling: number, private initial: number) {
    if (!Number.isInteger(ceiling) || ceiling < 1 || !Number.isInteger(initial) || initial < 1) {
      throw new Error("Concurrency limits must be positive integers.");
    }
  }

  limit(model: string): number {
    return this.state(model).capacity;
  }

  run<T>(model: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const limit = this.state(model);
    return limit.pool.run(async () => {
      const reduction = limit.reduction;
      try {
        const value = await task();
        if (reduction === limit.reduction && ++limit.successes >= 4) {
          this.resize(limit, Math.min(this.ceiling, limit.capacity + 1));
        }
        return value;
      } catch (error) {
        if (reduction === limit.reduction && error instanceof ModelTurnError &&
            error.failure.category === "quota" && /rate limit|429/i.test(error.failure.message)) {
          limit.reduction++;
          this.resize(limit, Math.max(1, Math.floor(limit.capacity * 0.75)));
        }
        throw error;
      }
    }, signal);
  }

  private state(model: string): ModelLimit {
    let limit = this.models.get(model);
    if (!limit) {
      const capacity = Math.min(this.initial, this.ceiling);
      limit = { pool: new Pool(capacity), capacity, successes: 0, reduction: 0 };
      this.models.set(model, limit);
    }
    return limit;
  }

  private resize(limit: ModelLimit, capacity: number): void {
    limit.successes = 0;
    limit.capacity = capacity;
    limit.pool.resize(capacity);
  }
}
