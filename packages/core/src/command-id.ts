export type PrimitiveKind = "act" | "sleep" | "sig" | "appr" | "now" | "uuid" | "all" | "race";

export class CommandIdScope {
  readonly path: string;
  private readonly counters = new Map<PrimitiveKind, number>();

  constructor(path = "root") {
    this.path = path;
  }

  next(kind: PrimitiveKind, label?: string): string {
    const idx = this.counters.get(kind) ?? 0;
    this.counters.set(kind, idx + 1);
    return label ? `${this.path}/${kind}:${idx}:${label}` : `${this.path}/${kind}:${idx}`;
  }

  patchId(patchName: string): string {
    // Independent namespace so patch presence/absence never shifts sibling command ordinals
    return `${this.path}/patch:${patchName}`;
  }

  child(combinator: "all" | "race", combinatorIndex: number, branchKey: string): CommandIdScope {
    return new CommandIdScope(`${this.path}/${combinator}:${combinatorIndex}/branch:${branchKey}`);
  }

  nextCombinatorIndex(combinator: "all" | "race"): number {
    const idx = this.counters.get(combinator) ?? 0;
    this.counters.set(combinator, idx + 1);
    return idx;
  }
}
