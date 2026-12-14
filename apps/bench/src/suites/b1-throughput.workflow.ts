import { defineActivity, defineWorkflow } from "@hrbn/chronograph-sdk";
import { z } from "zod";

export const benchHttpStepActivity = defineActivity({
  name: "bench-step",
  input: z.object({ pad: z.string(), step: z.number() }),
  output: z.object({ pad: z.string(), step: z.number() }),
  async run(_ctx, inp) {
    return { pad: inp.pad, step: inp.step + 1 };
  },
});

export const benchHttpWorkflow = defineWorkflow({
  name: "bench-5step-http",
  queue: "bench-http",
  input: z.object({ pad: z.string() }),
  async run(ctx, inp) {
    let cur = { pad: inp.pad, step: 0 };
    for (let i = 0; i < 5; i++) {
      cur = await ctx.activity(benchHttpStepActivity, cur);
    }
    return cur;
  },
});
