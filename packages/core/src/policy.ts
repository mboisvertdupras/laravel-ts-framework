export type Access =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason?: string; readonly status?: 403 | 404 };

export function allow(): Access {
  return { allowed: true };
}

export function deny(reason?: string, status: 403 | 404 = 403): Access {
  return { allowed: false, reason, status };
}

export function allowIf(condition: boolean, reason?: string, status: 403 | 404 = 403): Access {
  return condition ? allow() : deny(reason, status);
}

export type PolicyFn<TUser, TTarget = undefined> = TTarget extends undefined
  ? (user: TUser) => Access | Promise<Access>
  : (user: TUser, target: TTarget) => Access | Promise<Access>;

export function definePolicy<TUser, TTarget = undefined>(
  fn: TTarget extends undefined
    ? (user: TUser) => boolean | Access | Promise<boolean | Access>
    : (user: TUser, target: TTarget) => boolean | Access | Promise<boolean | Access>,
): PolicyFn<TUser, TTarget> {
  return (async (user: TUser, target?: TTarget) => {
    const result = await (fn as (u: TUser, t?: TTarget) => boolean | Access | Promise<boolean | Access>)(
      user,
      target,
    );
    return typeof result === "boolean" ? allowIf(result) : result;
  }) as PolicyFn<TUser, TTarget>;
}

export type GateFn<TUser = any, TTarget = any> = (
  user: TUser,
  target?: TTarget,
) => boolean | Access | Promise<boolean | Access>;

export class GateRegistry<TUser = any> {
  private readonly gates = new Map<string, GateFn<TUser, any>>();

  define<TTarget = unknown>(ability: string, fn: GateFn<TUser, TTarget>): this {
    this.gates.set(ability, fn);
    return this;
  }

  async inspect(ability: string, user: TUser, target?: unknown): Promise<Access> {
    const fn = this.gates.get(ability);
    if (!fn) {
      return deny(`Unknown ability "${ability}".`);
    }
    const res = await fn(user, target);
    return typeof res === "boolean" ? allowIf(res) : res;
  }

  async allows(ability: string, user: TUser, target?: unknown): Promise<boolean> {
    return (await this.inspect(ability, user, target)).allowed;
  }

  async denies(ability: string, user: TUser, target?: unknown): Promise<boolean> {
    return !(await this.allows(ability, user, target));
  }
}

export function defineGate<TUser = any, TTarget = unknown>(
  fn: GateFn<TUser, TTarget>,
): GateFn<TUser, TTarget> {
  return fn;
}
