import { describe, expect, it } from 'vitest';
import {
  driftPct,
  evaluate,
  planPurchases,
  splitAmount,
  targetsAddUp,
  trackingError,
  validatePosition,
  validatePositions,
  waterFill,
  type Problem,
} from './allocation';
import { PortfolioValidationError, type Position, type PurchasePlan } from './types';

const MIN_ORDER = 5_000;

const EMPTY_PIE: readonly Position[] = [
  { name: 'A', ticker: 'AAA', targetPct: 80.0, holding: 0 },
  { name: 'B', ticker: 'BBB', targetPct: 10.0, holding: 0 },
  { name: 'C', ticker: 'CCC', targetPct: 10.0, holding: 0 },
];

function buys(plan: PurchasePlan): number[] {
  return plan.positions.map((position) => position.buy);
}

/** Measured against the portfolio plus the whole deposit, as the search does. */
function scoreOf(plan: PurchasePlan): number {
  const values = plan.positions.map((position) => position.holding + position.buy);
  return trackingError(
    plan.positions.map((position) => position.targetPct),
    values,
    values.reduce((total, value) => total + value, 0) + plan.leftover,
  );
}

/** Deterministic PRNG (mulberry32), seeded per case for reproducible coverage. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInt(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

function choice<T>(random: () => number, options: readonly T[]): T {
  return options[randomInt(random, 0, options.length - 1)]!;
}

function bestByExhaustiveSearch(
  positions: readonly Position[],
  budget: number,
  minOrder: number,
): number {
  const totalValue =
    positions.reduce((total, position) => total + position.holding, 0) + budget;
  // planPurchases only ever buys positions still below target once the deposit
  // is counted, so every subset of those is the space it must be optimal over.
  const underweight = positions
    .map((_, index) => index)
    .filter(
      (index) =>
        positions[index]!.holding < (positions[index]!.targetPct / 100) * totalValue,
    );
  const problem: Problem = {
    weights: positions.map((position) => position.targetPct),
    holdings: positions.map((position) => position.holding),
    budget,
    minOrder,
    prices: positions.map((position) => position.price),
    pool: underweight,
  };
  let best = Infinity;
  const shares = positions.map(() => 0);
  const funded: number[] = [];
  // Every share count that fits the budget, and every subset of the positions
  // without a price, which split what is left.
  const visit = (rank: number, spent: number): void => {
    if (rank === underweight.length) {
      best = Math.min(best, evaluate(problem, shares, funded).score);
      return;
    }
    const index = underweight[rank]!;
    const { price } = positions[index]!;
    visit(rank + 1, spent);
    if (price === undefined) {
      funded.push(index);
      visit(rank + 1, spent);
      funded.pop();
      return;
    }
    let count = Math.max(1, Math.ceil(minOrder / price));
    while (spent + count * price <= budget) {
      shares[index] = count * price;
      visit(rank + 1, spent + count * price);
      count += 1;
    }
    shares[index] = 0;
  };
  visit(0, 0);
  return best;
}

describe('planPurchases', () => {
  it('splits an empty portfolio by plain percentages', () => {
    const plan = planPurchases(EMPTY_PIE, 100_000, MIN_ORDER);

    expect(buys(plan)).toEqual([80_000, 10_000, 10_000]);
    expect(plan.invested).toBe(100_000);
    expect(plan.leftover).toBe(0);
  });

  it('sends money to the underweight position first', () => {
    const positions: Position[] = [
      { name: 'Rich', ticker: 'AAA', targetPct: 50.0, holding: 200_000 },
      { name: 'Poor', ticker: 'BBB', targetPct: 50.0, holding: 100_000 },
    ];

    const plan = planPurchases(positions, 60_000, MIN_ORDER);

    expect(buys(plan)).toEqual([0, 60_000]);
    expect(plan.driftAfterPct).toBeLessThan(plan.driftBeforePct);
  });

  it('leaves a position already above target alone', () => {
    const positions: Position[] = [
      { name: 'Over', ticker: 'AAA', targetPct: 10.0, holding: 500_000 },
      { name: 'Under', ticker: 'BBB', targetPct: 90.0, holding: 100_000 },
    ];

    const plan = planPurchases(positions, 50_000, MIN_ORDER);

    expect(plan.positions[0]!.buy).toBe(0);
    expect(plan.positions[1]!.buy).toBe(50_000);
  });

  it('always invests the whole budget once it clears the minimum', () => {
    const positions: Position[] = [
      { name: 'A', ticker: 'AAA', targetPct: 40.0, holding: 33_333 },
      { name: 'B', ticker: 'BBB', targetPct: 35.0, holding: 12_000 },
      { name: 'C', ticker: 'CCC', targetPct: 25.0, holding: 0 },
    ];

    const plan = planPurchases(positions, 77_777, MIN_ORDER);

    expect(plan.invested).toBe(77_777);
    expect(plan.leftover).toBe(0);
  });

  it('never places an order smaller than the minimum', () => {
    const positions: Position[] = [
      { name: 'Big', ticker: 'AAA', targetPct: 96.0, holding: 0 },
      { name: 'Tiny', ticker: 'BBB', targetPct: 4.0, holding: 0 },
    ];

    const plan = planPurchases(positions, 20_000, MIN_ORDER);

    expect(plan.positions.every((p) => p.buy === 0 || p.buy >= MIN_ORDER)).toBe(true);
  });

  it('buys nothing for a deposit below the minimum', () => {
    const plan = planPurchases(EMPTY_PIE, 4_999, MIN_ORDER);

    expect(buys(plan)).toEqual([0, 0, 0]);
    expect(plan.invested).toBe(0);
    expect(plan.leftover).toBe(4_999);
  });

  it('skips a tiny target rather than wildly overshooting it', () => {
    const positions: Position[] = [
      { name: 'Tiny', ticker: 'AAA', targetPct: 2.0, holding: 0 },
      { name: 'Huge', ticker: 'BBB', targetPct: 98.0, holding: 500 },
    ];

    const plan = planPurchases(positions, 10_000, MIN_ORDER);

    expect(buys(plan)).toEqual([0, 10_000]);
  });

  it('buys a tiny target when that fits the pie better', () => {
    const positions: Position[] = [
      { name: 'A', ticker: 'AAA', targetPct: 66.67, holding: 0 },
      { name: 'B', ticker: 'BBB', targetPct: 25.0, holding: 0 },
      { name: 'C', ticker: 'CCC', targetPct: 4.17, holding: 0 },
      { name: 'D', ticker: 'DDD', targetPct: 4.16, holding: 0 },
    ];

    const plan = planPurchases(positions, 100_000, MIN_ORDER);

    expect(plan.positions[2]!.buy).toBeGreaterThanOrEqual(MIN_ORDER);
    expect(plan.positions[3]!.buy).toBeGreaterThanOrEqual(MIN_ORDER);
  });

  it('never tops up a position already on target, even where that would score better', () => {
    const positions: Position[] = [
      { name: 'Core', ticker: 'AAA', targetPct: 89.95, holding: 90_000 },
      ...['BBB', 'CCC', 'DDD', 'EEE', 'FFF'].map((ticker) => ({
        name: ticker,
        ticker,
        targetPct: 2.01,
        holding: 0,
      })),
    ];

    const plan = planPurchases(positions, 10_000, MIN_ORDER);

    expect(plan.positions[0]!.buy).toBe(0);
    expect(plan.invested).toBe(10_000);
  });

  it('puts skipped positions first in line next round', () => {
    const positions: Position[] = [
      { name: 'A', ticker: 'AAA', targetPct: 50.0, holding: 0 },
      { name: 'B', ticker: 'BBB', targetPct: 50.0, holding: 0 },
    ];

    const first = planPurchases(positions, 6_000, MIN_ORDER);
    const boughtFirst = first.positions.find((p) => p.buy)!.name;
    const grown = first.positions.map((position) => ({
      name: position.name,
      ticker: position.ticker,
      targetPct: position.targetPct,
      holding: position.holding + position.buy,
    }));

    const second = planPurchases(grown, 6_000, MIN_ORDER);
    const boughtSecond = second.positions.find((p) => p.buy)!.name;

    expect(boughtSecond).not.toBe(boughtFirst);
  });

  it.each(Array.from({ length: 120 }, (_, seed) => seed))(
    'matches exhaustive subset search (seed %i)',
    (seed) => {
      const random = mulberry32(seed);
      const size = randomInt(random, 2, 7);
      const rawWeights = Array.from({ length: size }, () =>
        choice(random, [1.0, 2.5, 5.0, 10.0, 20.0, 40.0]),
      );
      const scale = rawWeights.reduce((total, weight) => total + weight, 0);
      const positions: Position[] = rawWeights.map((weight, index) => ({
        name: `P${index}`,
        ticker: `T${index}`,
        targetPct: (weight / scale) * 100,
        holding: choice(random, [0, 0, randomInt(random, 0, 200_000)]),
      }));
      const budget = choice(random, [5_000, 8_000, 20_000, 50_000, 100_000, 300_000]);

      const plan = planPurchases(positions, budget, MIN_ORDER);
      const best = bestByExhaustiveSearch(positions, budget, MIN_ORDER);

      expect(scoreOf(plan)).toBeLessThanOrEqual(best + 1e-6);
    },
  );
});

describe('planPurchases with share prices', () => {
  const SMALL_MIN_ORDER = 1_000;

  it('buys a position with a price in whole shares and hands the rest to the others', () => {
    const positions: Position[] = [
      { name: 'Priced', ticker: 'AAA', targetPct: 50.0, holding: 0, price: 3_000 },
      { name: 'Free', ticker: 'BBB', targetPct: 50.0, holding: 0 },
    ];

    const plan = planPurchases(positions, 20_000, SMALL_MIN_ORDER);

    expect(buys(plan)).toEqual([9_000, 11_000]);
    expect(plan.leftover).toBe(0);
    expect(plan.positions[0]!.price).toBe(3_000);
    expect(plan.positions[1]!.price).toBeUndefined();
  });

  it('picks the share count that fits best, not just the one rounded down', () => {
    const positions: Position[] = [
      { name: 'Priced', ticker: 'AAA', targetPct: 50.0, holding: 0, price: 3_000 },
      { name: 'Free', ticker: 'BBB', targetPct: 50.0, holding: 0 },
    ];

    const plan = planPurchases(positions, 11_800, SMALL_MIN_ORDER);

    expect(buys(plan)).toEqual([6_000, 5_800]);
  });

  it('keeps money only where one more share would overshoot', () => {
    const positions: Position[] = [
      { name: 'Cheap', ticker: 'AAA', targetPct: 50.0, holding: 0, price: 1_000 },
      { name: 'Dear', ticker: 'BBB', targetPct: 50.0, holding: 0, price: 10_000 },
    ];

    const plan = planPurchases(positions, 24_000, SMALL_MIN_ORDER);

    expect(buys(plan)).toEqual([12_000, 10_000]);
    expect(plan.leftover).toBe(2_000);
  });

  it('skips rather than waits when a share fits the deposit but overshoots the target', () => {
    const positions: Position[] = [
      { name: 'Tiny', ticker: 'AAA', targetPct: 2.0, holding: 0, price: 3_000 },
      { name: 'Rest', ticker: 'BBB', targetPct: 98.0, holding: 0 },
    ];

    const plan = planPurchases(positions, 100_000, MIN_ORDER);

    expect(buys(plan)).toEqual([0, 100_000]);
    expect(plan.positions[0]!.waiting).toBe(false);
  });

  it('tells a position to wait when one share costs more than the budget', () => {
    const positions: Position[] = [
      { name: 'Dear', ticker: 'AAA', targetPct: 40.0, holding: 50_000, price: 16_000 },
      { name: 'Over', ticker: 'BBB', targetPct: 60.0, holding: 100_000 },
    ];

    const plan = planPurchases(positions, 4_000, SMALL_MIN_ORDER);

    expect(buys(plan)).toEqual([0, 0]);
    expect(plan.leftover).toBe(4_000);
    expect(plan.positions.map((position) => position.waiting)).toEqual([true, false]);
  });

  it('keeps investing in the others while one position waits', () => {
    const positions: Position[] = [
      { name: 'Dear', ticker: 'AAA', targetPct: 40.0, holding: 0, price: 16_000 },
      { name: 'Cheap', ticker: 'BBB', targetPct: 30.0, holding: 0 },
      { name: 'Cheaper', ticker: 'CCC', targetPct: 30.0, holding: 0 },
    ];

    const plan = planPurchases(positions, 10_000, SMALL_MIN_ORDER);

    expect(buys(plan)).toEqual([0, 5_000, 5_000]);
    expect(plan.leftover).toBe(0);
    expect(plan.positions.map((position) => position.waiting)).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('keeps the money whole shares cannot use', () => {
    const positions: Position[] = [
      { name: 'A', ticker: 'AAA', targetPct: 50.0, holding: 0, price: 10_000 },
      { name: 'B', ticker: 'BBB', targetPct: 50.0, holding: 0, price: 10_000 },
    ];

    const plan = planPurchases(positions, 25_000, SMALL_MIN_ORDER);

    expect(buys(plan)).toEqual([10_000, 10_000]);
    expect(plan.invested).toBe(20_000);
    expect(plan.leftover).toBe(5_000);
    expect(plan.positions.some((position) => position.waiting)).toBe(false);
  });

  it('does not mark a position that is already on target as waiting', () => {
    const positions: Position[] = [
      { name: 'Full', ticker: 'AAA', targetPct: 50.0, holding: 100_000, price: 16_000 },
      { name: 'Low', ticker: 'BBB', targetPct: 50.0, holding: 90_000 },
    ];

    const plan = planPurchases(positions, 4_000, SMALL_MIN_ORDER);

    expect(plan.positions[0]!.waiting).toBe(false);
    expect(buys(plan)).toEqual([0, 4_000]);
  });

  it('does not mark a position as waiting when the budget is below the minimum order', () => {
    const positions: Position[] = [
      { name: 'Dear', ticker: 'AAA', targetPct: 100.0, holding: 0, price: 16_000 },
    ];

    const plan = planPurchases(positions, 4_000, MIN_ORDER);

    expect(plan.leftover).toBe(4_000);
    expect(plan.positions[0]!.waiting).toBe(false);
  });

  it('also waits when the shares that reach the minimum order cost more than the budget', () => {
    const positions: Position[] = [
      { name: 'Cheap', ticker: 'AAA', targetPct: 100.0, holding: 0, price: 3_000 },
    ];

    const plan = planPurchases(positions, 4_000, 3_500);

    expect(buys(plan)).toEqual([0]);
    expect(plan.leftover).toBe(4_000);
    expect(plan.positions[0]!.waiting).toBe(true);
  });

  it('does not wait once a share is bought', () => {
    const positions: Position[] = [
      { name: 'Cheap', ticker: 'AAA', targetPct: 100.0, holding: 0, price: 3_000 },
    ];

    const plan = planPurchases(positions, 4_000, SMALL_MIN_ORDER);

    expect(buys(plan)).toEqual([3_000]);
    expect(plan.positions[0]!.waiting).toBe(false);
  });

  it('raises the minimum order to whole shares', () => {
    const positions: Position[] = [
      { name: 'Small', ticker: 'AAA', targetPct: 5.0, holding: 0, price: 3_000 },
      { name: 'Rest', ticker: 'BBB', targetPct: 95.0, holding: 0 },
    ];

    const plan = planPurchases(positions, 100_000, MIN_ORDER);

    const bought = plan.positions[0]!.buy;
    expect(bought === 0 || bought >= 6_000).toBe(true);
    expect(bought % 3_000).toBe(0);
  });

  it.each(Array.from({ length: 120 }, (_, seed) => seed))(
    'matches exhaustive search over share counts (seed %i)',
    (seed) => {
      const random = mulberry32(1_000 + seed);
      const size = randomInt(random, 2, 7);
      const budget = choice(random, [5_000, 8_000, 20_000, 50_000, 100_000, 300_000]);
      const rawWeights = Array.from({ length: size }, () =>
        choice(random, [1.0, 2.5, 5.0, 10.0, 20.0, 40.0]),
      );
      const scale = rawWeights.reduce((total, weight) => total + weight, 0);
      const positions: Position[] = rawWeights.map((weight, index) => {
        // How many shares the whole budget buys, so the exhaustive search stays
        // small; 0 leaves the position without a price.
        const sharesInBudget = choice(random, [0, 0, 0.6, 1.5, 3, 7]);
        return {
          name: `P${index}`,
          ticker: `T${index}`,
          targetPct: (weight / scale) * 100,
          holding: choice(random, [0, 0, randomInt(random, 0, 200_000)]),
          ...(sharesInBudget === 0
            ? {}
            : { price: Math.round(budget / sharesInBudget) }),
        };
      });

      const plan = planPurchases(positions, budget, MIN_ORDER);
      const best = bestByExhaustiveSearch(positions, budget, MIN_ORDER);

      expect(scoreOf(plan)).toBeLessThanOrEqual(best + 1e-6);
      expect(plan.invested + plan.leftover).toBe(budget);
      plan.positions.forEach((position, index) => {
        const { price } = positions[index]!;
        if (price !== undefined) {
          expect(position.buy % price).toBe(0);
        }
        expect(position.buy === 0 || position.buy >= MIN_ORDER).toBe(true);
      });
      if (plan.positions.some((item) => item.buy > 0 && item.price === undefined)) {
        expect(plan.leftover).toBe(0);
      }
    },
  );
});

describe('waterFill', () => {
  it('spreads the total and respects every floor', () => {
    const values = waterFill([50.0, 30.0, 20.0], [0.0, 40_000.0, 0.0], 100_000);

    expect(values.reduce((total, value) => total + value, 0)).toBeCloseTo(100_000);
    expect(values[1]!).toBeGreaterThanOrEqual(40_000);
    expect(values.every((value) => value >= 0)).toBe(true);
  });

  it('returns the floors when the total cannot cover them', () => {
    expect(waterFill([50.0, 50.0], [9_000.0, 9_000.0], 10_000)).toEqual([
      9_000.0, 9_000.0,
    ]);
  });
});

describe('splitAmount', () => {
  it('matches plain percentages', () => {
    expect(splitAmount(100_000, [80.0, 10.0, 10.0])).toEqual([80_000, 10_000, 10_000]);
  });

  it('never loses a unit', () => {
    const shares = splitAmount(100, [1.0, 1.0, 1.0]);

    expect(shares.reduce((total, value) => total + value, 0)).toBe(100);
    expect(shares).toEqual([34, 33, 33]);
  });

  it.each([0, -1])('splits nothing into all zeros for amount %i', (amount) => {
    expect(splitAmount(amount, [80.0, 20.0])).toEqual([0, 0]);
  });
});

describe('driftPct', () => {
  it('measures the share sitting in the wrong position', () => {
    expect(driftPct([50.0, 50.0], [7_000.0, 3_000.0])).toBeCloseTo(20.0);
    expect(driftPct([50.0, 50.0], [5_000.0, 5_000.0])).toBeCloseTo(0.0);
    expect(driftPct([50.0, 50.0], [0.0, 0.0])).toBe(0.0);
  });
});

describe('validatePosition', () => {
  const OTHERS: readonly Position[] = [
    { name: '', ticker: 'AAA', targetPct: 200, holding: 0 },
  ];

  it('accepts a good position even when the total is not 100', () => {
    const position = { name: '', ticker: 'BBB', targetPct: 10, holding: 0 };

    expect(() => validatePosition(position, OTHERS)).not.toThrow();
  });

  it.each([
    [
      { ticker: ' ', targetPct: 10, holding: 0 },
      'Every position needs a ticker.',
      'tickerRequired',
    ],
    [
      { ticker: 'AAA', targetPct: 10, holding: 0 },
      'Each ticker can only be used once.',
      'duplicateTicker',
    ],
    [
      { ticker: 'BBB', targetPct: 0, holding: 0 },
      'Every target needs to be more than 0%.',
      'positiveTarget',
    ],
    [
      { ticker: 'BBB', targetPct: 10, holding: -1 },
      "A holding can't be negative.",
      'negativeHolding',
    ],
    [
      { ticker: 'BBB', targetPct: 10, holding: 0, price: 0 },
      'A share price must be a whole number above 0.',
      'invalidPrice',
    ],
    [
      { ticker: 'BBB', targetPct: 10, holding: 0, price: 12.5 },
      'A share price must be a whole number above 0.',
      'invalidPrice',
    ],
  ])('rejects %o', (fields, message, code) => {
    const position = { name: '', ...fields };

    expect(() => validatePosition(position, OTHERS)).toThrow(message);
    try {
      validatePosition(position, OTHERS);
    } catch (error) {
      expect(error).toMatchObject({ issue: { code } });
    }
  });
});

describe('targetsAddUp', () => {
  const atTarget = (targetPct: number): readonly Position[] => [
    { name: '', ticker: 'A', targetPct, holding: 0 },
  ];

  it('uses the same tolerance as validatePositions', () => {
    expect(targetsAddUp(atTarget(100.005))).toBe(true);
    expect(targetsAddUp(atTarget(99))).toBe(false);
  });
});

describe('validatePositions', () => {
  it('includes the total in a typed issue for localized validation', () => {
    const positions = [{ name: '', ticker: 'AAA', targetPct: 90.5, holding: 0 }];

    expect(() => validatePositions(positions)).toThrow(PortfolioValidationError);
    try {
      validatePositions(positions);
    } catch (error) {
      expect(error).toMatchObject({ issue: { code: 'targetsTotal', totalPct: 90.5 } });
    }
  });
  it('accepts targets summing to 100', () => {
    expect(() => validatePositions(EMPTY_PIE)).not.toThrow();
  });

  it('accepts a position without a name, since the ticker identifies it', () => {
    expect(() =>
      validatePositions([{ name: '', ticker: 'AAA', targetPct: 100.0, holding: 0 }]),
    ).not.toThrow();
  });

  it.each<[string, readonly Position[]]>([
    ['empty', []],
    ['under 100', [{ name: 'A', ticker: 'AAA', targetPct: 90.0, holding: 0 }]],
    [
      'duplicate tickers',
      [
        { name: 'A', ticker: 'AAA', targetPct: 60.0, holding: 0 },
        { name: 'B', ticker: 'AAA', targetPct: 40.0, holding: 0 },
      ],
    ],
    ['blank ticker', [{ name: 'A', ticker: ' ', targetPct: 100.0, holding: 0 }]],
    [
      'zero target',
      [
        { name: 'A', ticker: 'AAA', targetPct: 100.0, holding: 0 },
        { name: 'B', ticker: 'BBB', targetPct: 0.0, holding: 0 },
      ],
    ],
    ['negative holding', [{ name: 'A', ticker: 'AAA', targetPct: 100.0, holding: -1 }]],
  ])('rejects a broken portfolio: %s', (_label, positions) => {
    expect(() => validatePositions(positions)).toThrow(PortfolioValidationError);
  });
});
