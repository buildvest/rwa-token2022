/*
 * REFERENCE EXTRACT — BuildVest private NestJS backend (src/modules/tokenization).
 * Shown for review only; NOT compiled in this repository. It depends on platform
 * services that are not published here (Prisma schema, Blnk ledger client, KMS signing service, admin/notification modules). § and T-numbers in comments refer
 * to the internal design doc; docs/ARCHITECTURE.md is the public summary.
 * Copyright (c) BuildVest. All rights reserved.
 */

import { OnchainOpStatus, OnchainOpType } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';

/**
 * Crash-recovery balance rule shared by TGE / claim release / trade settlement
 * (T5.5d–f): an op whose tx may have landed before its row was updated is
 * "recovered" — confirmed WITHOUT resubmission — when the destination ATA's
 * actual balance already covers the NET of every CONFIRMED op touching it
 * (inbound mints+transfers MINUS outbound transfers+burns) PLUS this op's
 * amount. Netting matters once an ATA has outbound history (an active trader's
 * wallet): counting inbound alone would under-estimate and a recovery MISS
 * re-submits — the one path that could double-move tokens.
 */
export async function expectedNetOnAta(
  prisma: PrismaService,
  ata: string,
): Promise<bigint> {
  const [inbound, outbound] = await Promise.all([
    prisma.onchainOperation.findMany({
      where: {
        status: OnchainOpStatus.CONFIRMED,
        type: { in: [OnchainOpType.MINT_TO, OnchainOpType.TRANSFER] },
        payload: { path: ['destinationAta'], equals: ata },
      },
      select: { payload: true },
    }),
    prisma.onchainOperation.findMany({
      where: {
        status: OnchainOpStatus.CONFIRMED,
        type: { in: [OnchainOpType.TRANSFER, OnchainOpType.BURN] },
        payload: { path: ['sourceAta'], equals: ata },
      },
      select: { payload: true },
    }),
  ]);
  const sum = (rows: { payload: unknown }[]) =>
    rows.reduce(
      (acc, row) =>
        acc + BigInt((row.payload as { amount?: string })?.amount ?? '0'),
      0n,
    );
  return sum(inbound) - sum(outbound);
}
