import type { Clock } from "./clock.js";

const CROCKFORD_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export const Str = {
  slug(value: string, separator = "-"): string {
    return value
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, separator)
      .replace(new RegExp(`^${escapeRegExp(separator)}+|${escapeRegExp(separator)}+$`, "g"), "");
  },

  camel(value: string): string {
    const studly = Str.studly(value);
    return studly.length === 0 ? "" : studly[0]!.toLowerCase() + studly.slice(1);
  },

  snake(value: string, delimiter = "_"): string {
    return value
      .replace(/([a-z0-9])([A-Z])/g, `$1${delimiter}$2`)
      .replace(/[\s\-_]+/g, delimiter)
      .toLowerCase()
      .replace(new RegExp(`^${escapeRegExp(delimiter)}+|${escapeRegExp(delimiter)}+$`, "g"), "");
  },

  kebab(value: string): string {
    return Str.snake(value, "-");
  },

  studly(value: string): string {
    return value
      .split(/[^a-zA-Z0-9]+/)
      .filter(Boolean)
      .map((part) => part[0]!.toUpperCase() + part.slice(1))
      .join("");
  },

  title(value: string): string {
    return value
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase())
      .join(" ");
  },

  squish(value: string): string {
    return value.trim().replace(/\s+/g, " ");
  },

  limit(value: string, limit = 100, end = "..."): string {
    const chars = [...value];
    if (chars.length <= limit) return value;
    return chars.slice(0, Math.max(0, limit)).join("") + end;
  },

  words(value: string, wordsCount = 100, end = "..."): string {
    const parts = value.trim().split(/\s+/).filter(Boolean);
    if (parts.length <= wordsCount) return value;
    return parts.slice(0, Math.max(0, wordsCount)).join(" ") + end;
  },

  mask(value: string, char = "*", index = 0, length?: number): string {
    const chars = [...value];
    const start = index < 0 ? Math.max(0, chars.length + index) : Math.min(index, chars.length);
    const count = length === undefined ? Math.max(0, chars.length - start) : Math.max(0, length);
    const segment = char.slice(0, 1) || "*";
    return [
      ...chars.slice(0, start),
      ...Array.from({ length: Math.min(count, chars.length - start) }, () => segment),
      ...chars.slice(start + count),
    ].join("");
  },

  before(subject: string, search: string): string {
    if (search === "") return subject;
    const idx = subject.indexOf(search);
    return idx === -1 ? subject : subject.slice(0, idx);
  },

  after(subject: string, search: string): string {
    if (search === "") return subject;
    const idx = subject.indexOf(search);
    return idx === -1 ? subject : subject.slice(idx + search.length);
  },

  between(subject: string, from: string, to: string): string {
    if (from === "" || to === "") return subject;
    const afterFrom = Str.after(subject, from);
    return Str.before(afterFrom, to);
  },

  startsWith(haystack: string, needles: string | readonly string[]): boolean {
    const list = Array.isArray(needles) ? needles : [needles];
    return list.some((n) => haystack.startsWith(n));
  },

  endsWith(haystack: string, needles: string | readonly string[]): boolean {
    const list = Array.isArray(needles) ? needles : [needles];
    return list.some((n) => haystack.endsWith(n));
  },

  contains(haystack: string, needles: string | readonly string[]): boolean {
    const list = Array.isArray(needles) ? needles : [needles];
    return list.some((n) => haystack.includes(n));
  },

  plural(word: string, count = 2): string {
    if (Math.abs(count) === 1 || word.length === 0) return word;
    if (/(?:^|[^A-Z])[A-Z]{2,}$/.test(word)) {
      return /(?:S|X|Z|CH|SH)$/.test(word) ? `${word}es` : `${word}s`;
    }
    if (/(s|x|z|ch|sh)$/i.test(word)) return `${word}es`;
    if (/[^aeiou]y$/i.test(word)) return `${word.slice(0, -1)}ies`;
    return `${word}s`;
  },

  singular(word: string): string {
    if (/(?:^|[^A-Z])[A-Z]{2,}s$/.test(word)) {
      return word.slice(0, -1);
    }
    if (/ies$/i.test(word) && word.length > 3) return `${word.slice(0, -3)}y`;
    if (/(ses|xes|zes|ches|shes)$/i.test(word)) return word.slice(0, -2);
    if (/s$/i.test(word) && !/ss$/i.test(word)) return word.slice(0, -1);
    return word;
  },

  random(length = 16): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    let out = "";
    for (let i = 0; i < length; i++) {
      out += alphabet[bytes[i]! % alphabet.length]!;
    }
    return out;
  },

  uuid(): string {
    return crypto.randomUUID();
  },

  /** A lowercase ULID (Crockford base32, as Laravel's `HasUlids` writes it): 10 characters of time, 16 random. */
  ulid(clock?: Clock): string {
    let ts = clock ? clock.now().getTime() : Date.now();
    let timePart = "";
    for (let i = 0; i < 10; i++) {
      timePart = CROCKFORD_ALPHABET[ts % 32]! + timePart;
      ts = Math.floor(ts / 32);
    }
    const rand = new Uint8Array(16);
    crypto.getRandomValues(rand);
    let randPart = "";
    for (let i = 0; i < 16; i++) {
      randPart += CROCKFORD_ALPHABET[rand[i]! % 32]!;
    }
    return timePart + randPart;
  },
};

export const Num = {
  format(value: number, options: Intl.NumberFormatOptions & { readonly locale?: string } = {}): string {
    const { locale = "en-US", ...intl } = options;
    const minFrac = intl.minimumFractionDigits ?? 0;
    const maxFrac = intl.maximumFractionDigits ?? minFrac;
    const check = maxFrac > 0 ? normalizeZero(Number(value.toFixed(Math.min(20, maxFrac)))) : normalizeZero(value);
    return new Intl.NumberFormat(locale, intl).format(check === 0 ? 0 : normalizeZero(value));
  },

  currency(value: number, currency = "USD", locale = "en-US"): string {
    return new Intl.NumberFormat(locale, { style: "currency", currency }).format(normalizeZero(value));
  },

  percentage(value: number, precision = 0, locale = "en-US"): string {
    const rounded = normalizeZero(Number(value.toFixed(precision)));
    return (
      new Intl.NumberFormat(locale, {
        minimumFractionDigits: precision,
        maximumFractionDigits: precision,
      }).format(rounded === 0 ? 0 : normalizeZero(value)) + "%"
    );
  },

  fileSize(bytes: number, precision = 0): string {
    const units = ["B", "KB", "MB", "GB", "TB", "PB"];
    let size = Math.max(0, bytes);
    let unitIndex = 0;
    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex++;
    }
    let rounded = normalizeZero(Number(size.toFixed(unitIndex === 0 ? 0 : precision)));
    while (rounded >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex++;
      rounded = normalizeZero(Number(size.toFixed(precision)));
    }
    return `${rounded} ${units[unitIndex]!}`;
  },

  abbreviate(value: number, precision = 1): string {
    return formatUnitScale(value, precision, ["", "K", "M", "B", "T"], "");
  },

  clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
  },

  ordinal(value: number): string {
    const mod100 = Math.abs(value) % 100;
    if (mod100 >= 11 && mod100 <= 13) return `${value}th`;
    switch (Math.abs(value) % 10) {
      case 1:
        return `${value}st`;
      case 2:
        return `${value}nd`;
      case 3:
        return `${value}rd`;
      default:
        return `${value}th`;
    }
  },

  forHumans(value: number, precision = 1): string {
    return formatUnitScale(value, precision, ["", "thousand", "million", "billion", "trillion"], " ");
  },

  pairs(to: number, by: number, start = 0): Array<[number, number]> {
    if (by <= 0 || to < start) return [];
    const out: Array<[number, number]> = [];
    for (let cursor = start; cursor <= to; cursor += by) {
      out.push([cursor, Math.min(to, cursor + by - 1)]);
    }
    return out;
  },
};

export const NumberUtils = Num;

export type LotteryRng = () => number;

function defaultCryptoRng(): number {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0]! / 4_294_967_296;
}

/**
 * Instance-scoped, zero-global-state probability helper modeled after Laravel's `Lottery`.
 */
export class Lottery<TWin = boolean, TLose = boolean> {
  private winHandler?: () => Promise<TWin> | TWin;
  private loseHandler?: () => Promise<TLose> | TLose;

  private constructor(
    private readonly chances: number,
    private readonly outOf: number,
    private readonly rng: LotteryRng = defaultCryptoRng,
  ) {}

  static odds(chances: number, outOf = 1, rng: LotteryRng = defaultCryptoRng): Lottery {
    return new Lottery(chances, Math.max(1, outOf), rng);
  }

  static alwaysWin(): Lottery {
    return new Lottery(1, 1, () => 0);
  }

  static alwaysLose(): Lottery {
    return new Lottery(0, 1, () => 0.99);
  }

  static sequence(outcomes: readonly boolean[]): Lottery {
    let idx = 0;
    return new Lottery(1, 2, () => {
      const win = outcomes[Math.min(idx++, outcomes.length - 1)] ?? false;
      return win ? 0.1 : 0.9;
    });
  }

  withRng(rng: LotteryRng): Lottery<TWin, TLose> {
    const next = new Lottery<TWin, TLose>(this.chances, this.outOf, rng);
    next.winHandler = this.winHandler;
    next.loseHandler = this.loseHandler;
    return next;
  }

  winner<TNextWin>(fn: () => Promise<TNextWin> | TNextWin): Lottery<TNextWin, TLose> {
    const next = new Lottery<TNextWin, TLose>(this.chances, this.outOf, this.rng);
    next.winHandler = fn;
    next.loseHandler = this.loseHandler;
    return next;
  }

  loser<TNextLose>(fn: () => Promise<TNextLose> | TNextLose): Lottery<TWin, TNextLose> {
    const next = new Lottery<TWin, TNextLose>(this.chances, this.outOf, this.rng);
    next.winHandler = this.winHandler;
    next.loseHandler = fn;
    return next;
  }

  wins(): boolean {
    if (this.chances <= 0) return false;
    if (this.chances >= this.outOf) return true;
    const threshold = this.chances / this.outOf;
    return this.rng() < threshold;
  }

  async choose(): Promise<TWin | TLose>;
  async choose(times: number): Promise<Array<TWin | TLose>>;
  async choose(times?: number): Promise<(TWin | TLose) | Array<TWin | TLose>> {
    if (times !== undefined) {
      const results: Array<TWin | TLose> = [];
      for (let i = 0; i < times; i++) {
        results.push(await this.runOnce());
      }
      return results;
    }
    return this.runOnce();
  }

  private async runOnce(): Promise<TWin | TLose> {
    if (this.wins()) {
      return this.winHandler ? await this.winHandler() : (true as unknown as TWin);
    }
    return this.loseHandler ? await this.loseHandler() : (false as unknown as TLose);
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) || n === 0 ? 0 : n;
}

function formatUnitScale(
  value: number,
  precision: number,
  units: readonly string[],
  separator: string,
): string {
  let scaled = value;
  let unitIndex = 0;
  while (Math.abs(scaled) >= 1000 && unitIndex < units.length - 1) {
    scaled /= 1000;
    unitIndex++;
  }
  let rounded = normalizeZero(Number(scaled.toFixed(unitIndex === 0 ? precision : precision)));
  while (Math.abs(rounded) >= 1000 && unitIndex < units.length - 1) {
    scaled /= 1000;
    unitIndex++;
    rounded = normalizeZero(Number(scaled.toFixed(precision)));
  }
  const unit = units[unitIndex] ?? "";
  return unit ? `${rounded}${separator}${unit}` : String(rounded);
}
