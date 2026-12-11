const DECIMAL_BRAND = Symbol.for("@tamarak/laravel-ts-core.Decimal");

/**
 * Exact fixed-point decimal representation backed by bigint to prevent IEEE-754 float drift.
 */
export class Decimal {
  readonly [DECIMAL_BRAND] = true;

  static [Symbol.hasInstance](instance: unknown): boolean {
    return Boolean(instance && typeof instance === "object" && DECIMAL_BRAND in instance);
  }

  private constructor(
    private readonly scaled: bigint,
    public readonly scale: number,
  ) {}

  static fromString(value: string, scale = 2): Decimal {
    const trimmed = value.trim();
    const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(trimmed);
    if (!match) {
      throw new Error(`Invalid decimal string: "${value}"`);
    }
    const sign = match[1] ? -1n : 1n;
    const whole = BigInt(match[2]!);
    const fracRaw = match[3] ?? "";
    if (fracRaw.length > scale) {
      throw new Error(`Decimal "${value}" exceeds scale ${scale}`);
    }
    const paddedFrac = fracRaw.padEnd(scale, "0");
    const factor = 10n ** BigInt(scale);
    const frac = paddedFrac.length > 0 ? BigInt(paddedFrac) : 0n;
    return new Decimal(sign * (whole * factor + frac), scale);
  }

  static fromMinorUnits(units: bigint | number, scale = 2): Decimal {
    return new Decimal(typeof units === "bigint" ? units : BigInt(units), scale);
  }

  add(other: Decimal): Decimal {
    this.assertSameScale(other);
    return new Decimal(this.scaled + other.scaled, this.scale);
  }

  subtract(other: Decimal): Decimal {
    this.assertSameScale(other);
    return new Decimal(this.scaled - other.scaled, this.scale);
  }

  equals(other: Decimal): boolean {
    return this.scale === other.scale && this.scaled === other.scaled;
  }

  toMinorUnits(): bigint {
    return this.scaled;
  }

  toString(): string {
    if (this.scale === 0) return this.scaled.toString();
    const sign = this.scaled < 0n ? "-" : "";
    const abs = this.scaled < 0n ? -this.scaled : this.scaled;
    const factor = 10n ** BigInt(this.scale);
    const whole = abs / factor;
    const frac = (abs % factor).toString().padStart(this.scale, "0");
    return `${sign}${whole}.${frac}`;
  }

  toJSON(): string {
    return this.toString();
  }

  private assertSameScale(other: Decimal): void {
    if (this.scale !== other.scale) {
      throw new Error(`Decimal scale mismatch: ${this.scale} vs ${other.scale}`);
    }
  }
}
