import { ConfirmedOp, expectedNetOnAta, hasLanded } from '../src/utils/ata-recovery';

describe('crash-recovery balance rule', () => {
  const ATA = 'ata-alice';
  const history: ConfirmedOp[] = [
    { type: 'MINT_TO', amount: 1_000n, destinationAta: ATA },
    { type: 'TRANSFER', amount: 300n, sourceAta: ATA, destinationAta: 'ata-bob' },
    { type: 'TRANSFER', amount: 50n, sourceAta: 'ata-carol', destinationAta: ATA },
    { type: 'BURN', amount: 100n, sourceAta: ATA },
    { type: 'MINT_TO', amount: 999n, destinationAta: 'ata-bob' },
    { type: 'FREEZE', amount: 0n, destinationAta: ATA },
  ];

  it('nets inbound against outbound for the ATA only', () => {
    expect(expectedNetOnAta(history, ATA)).toBe(650n);
    expect(expectedNetOnAta([], ATA)).toBe(0n);
  });

  it('recovers (does not re-send) when the balance already reflects the op', () => {
    expect(hasLanded({ confirmedOps: history, ata: ATA, onChainBalance: 850n, amount: 200n })).toBe(true);
  });

  it('re-sends when the balance does not reflect the op', () => {
    expect(hasLanded({ confirmedOps: history, ata: ATA, onChainBalance: 650n, amount: 200n })).toBe(false);
  });

  it('counting inbound alone would wrongly re-send on an active trader wallet', () => {
    const inboundOnly = history
      .filter((op) => op.destinationAta === ATA && (op.type === 'MINT_TO' || op.type === 'TRANSFER'))
      .reduce((sum, op) => sum + op.amount, 0n);
    // Naïve rule: 850 >= 1050 + 200 → false → a second, duplicate transfer.
    expect(850n >= inboundOnly + 200n).toBe(false);
    // Netted rule correctly sees the transfer already landed.
    expect(hasLanded({ confirmedOps: history, ata: ATA, onChainBalance: 850n, amount: 200n })).toBe(true);
  });
});
