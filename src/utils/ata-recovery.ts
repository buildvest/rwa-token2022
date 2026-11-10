/**
 * Crash-recovery balance rule shared by TGE, claim release and trade
 * settlement.
 *
 * An outbox op whose transaction may have landed before its row was updated
 * is "recovered" — confirmed WITHOUT resubmission — when the destination
 * ATA's actual balance already covers the NET of every CONFIRMED op touching
 * it (inbound mints + transfers MINUS outbound transfers + burns) PLUS this
 * op's amount.
 *
 * Netting matters once an ATA has outbound history (an active trader's
 * wallet): counting inbound alone would under-estimate, and a recovery MISS
 * re-submits — the one path that could double-move tokens.
 *
 * The platform runs this as two Prisma queries over JSON payloads (see
 * reference/backend/ata-recovery.util.ts); this is the same rule as a pure
 * function so it can be unit-tested.
 */
export type OnchainOpType =
  | 'CREATE_MINT'
  | 'CREATE_ATA'
  | 'MINT_TO'
  | 'TRANSFER'
  | 'BURN'
  | 'FREEZE'
  | 'THAW'
  | 'CLOSE_ACCOUNT'
  | 'CLOSE_MINT';

export interface ConfirmedOp {
  type: OnchainOpType;
  amount: bigint;
  sourceAta?: string;
  destinationAta?: string;
}

export function expectedNetOnAta(ops: ConfirmedOp[], ata: string): bigint {
  let net = 0n;
  for (const op of ops) {
    if (
      (op.type === 'MINT_TO' || op.type === 'TRANSFER') &&
      op.destinationAta === ata
    ) {
      net += op.amount;
    }
    if (
      (op.type === 'TRANSFER' || op.type === 'BURN') &&
      op.sourceAta === ata
    ) {
      net -= op.amount;
    }
  }
  return net;
}

/**
 * True when a prior attempt's transfer/mint of `amount` evidently landed:
 * confirm the op, never re-send.
 */
export function hasLanded(params: {
  confirmedOps: ConfirmedOp[];
  ata: string;
  onChainBalance: bigint;
  amount: bigint;
}): boolean {
  return (
    params.onChainBalance >=
    expectedNetOnAta(params.confirmedOps, params.ata) + params.amount
  );
}
