import { z } from "zod";

import { fn, error } from "./init";
import { anyone } from "./policies";
import * as properties from "./properties";

/** The stay is shorter than the property allows. */
export const minNights = error({
  details: z.object({ minNights: z.number(), nights: z.number() }),
  message: "Stay at least $minNights nights",
});

const nightsBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

/** Price a stay: nights × nightly rate + cleaning fee. Enforces minimum nights. */
export const priceStay = fn({
  input: z.object({ propertyId: z.uuid(), from: z.iso.date(), to: z.iso.date() }),
  authorize: anyone,
  output: z.object({ nights: z.number(), nightly: z.number(), cleaning: z.number(), total: z.number() }),
  async handler(ctx, input) {
    const { propertyId, from, to } = input;
    const p = await ctx.run(properties.get, { propertyId });
    const nights = nightsBetween(from, to);
    if (nights < p.minNights) throw ctx.error(minNights, { minNights: p.minNights, nights });

    return { nights, nightly: p.nightlyRate, cleaning: p.cleaningFee, total: nights * p.nightlyRate + p.cleaningFee };
  },
});
