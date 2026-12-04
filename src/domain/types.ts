/** One holding and the share of the portfolio it should represent. */
export interface Position {
  /** Exchange symbol used when placing the order; unique within the portfolio. */
  readonly ticker: string;
  /** Optional display name. */
  readonly name: string;
  /** Share of the whole portfolio this should be, in percent. */
  readonly targetPct: number;
  /** Current market value of the holding, in whole units of the portfolio currency. */
  readonly holding: number;
  /**
   * Price of one share, in whole units of the portfolio currency. Set only when
   * the broker sells whole shares, which makes every order a multiple of it.
   * Kept from the last time, and changed on the Invest screen, not in the editor.
   */
  readonly price?: number;
}

/** What one position does with this round's money. */
export interface PositionPlan {
  readonly ticker: string;
  readonly name: string;
  readonly targetPct: number;
  readonly holding: number;
  /** Amount to send to the broker now; 0 when the position is skipped. */
  readonly buy: number;
  /** Price of one share; absent when the position is bought by amount. */
  readonly price?: number;
  /**
   * Has a share price and is below target, yet gets nothing because the shares
   * that reach the minimum order cost more than the whole deposit.
   */
  readonly waiting: boolean;
  /** Share of the portfolio held before this round. */
  readonly currentPct: number;
  /** Share of the portfolio after the purchase. */
  readonly projectedPct: number;
}

/** Percentage points the position will still be off target by. */
export function gapPct(plan: PositionPlan): number {
  return plan.projectedPct - plan.targetPct;
}

/** The full set of orders for one deposit. */
export interface PurchasePlan {
  /** Per-position outcome, in portfolio order. */
  readonly positions: readonly PositionPlan[];
  /** Sum sent to the broker. */
  readonly invested: number;
  /** Budget that stays on the account: below the minimum order, or what whole shares leave. */
  readonly leftover: number;
  /** Share of the portfolio sitting in the wrong position before the purchase. */
  readonly driftBeforePct: number;
  /** The same measure after the purchase. */
  readonly driftAfterPct: number;
}

/** Positions this round buys nothing of, and that are not waiting for a bigger budget. */
export function skippedPositions(plan: PurchasePlan): readonly PositionPlan[] {
  return plan.positions.filter((position) => position.buy === 0 && !position.waiting);
}

/** Positions that must wait for a bigger budget before a whole share fits. */
export function waitingPositions(plan: PurchasePlan): readonly PositionPlan[] {
  return plan.positions.filter((position) => position.waiting);
}

/** Positions this round buys something of. */
export function orderedPositions(plan: PurchasePlan): readonly PositionPlan[] {
  return plan.positions.filter((position) => position.buy > 0);
}

/** One confirmed deposit and the orders it produced. */
export interface Round {
  /** Stable identifier, used for deletion and React list keys. */
  readonly id: string;
  /** ISO date (yyyy-mm-dd) the round was confirmed. */
  readonly on: string;
  /** Whole units ordered per ticker; skipped positions are left out. */
  readonly buys: Readonly<Record<string, number>>;
}

/** Total sent to the broker in this round. */
export function roundTotal(round: Round): number {
  return Object.values(round.buys).reduce((total, amount) => total + amount, 0);
}

/** Everything the app remembers between sessions. */
export interface Portfolio {
  /** The holdings and their target weights, in display order. */
  readonly positions: readonly Position[];
  /** ISO 4217 code of the currency every amount is expressed in. */
  readonly currency: string;
  /** Smallest amount worth sending as a single order. */
  readonly minOrder: number;
  /** Confirmed deposits, oldest first. */
  readonly rounds: readonly Round[];
}

/** Raised when positions do not form a valid target allocation. */
export class PortfolioValidationError extends Error {
  constructor(
    message: string,
    readonly issue:
      | {
          readonly code:
            | 'tickerRequired'
            | 'duplicateTicker'
            | 'positiveTarget'
            | 'negativeHolding'
            | 'invalidPrice'
            | 'emptyPortfolio';
        }
      | { readonly code: 'targetsTotal'; readonly totalPct: number },
  ) {
    super(message);
    this.name = 'PortfolioValidationError';
  }
}
