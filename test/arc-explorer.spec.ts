import { arcExplorerAddressUrl, arcExplorerTxUrl, arcNetworkLabel } from '../src/circle/arc-explorer';

describe('arc explorer links', () => {
  it('uses the testnet explorer for ARC-TESTNET wallets', () => {
    expect(arcExplorerTxUrl('0xabc', 'ARC-TESTNET')).toBe('https://explorer.testnet.arc.io/tx/0xabc');
    expect(arcNetworkLabel('ARC-TESTNET')).toBe('Arc Testnet');
  });

  it('uses the mainnet explorer only for ARC', () => {
    expect(arcExplorerAddressUrl('0xdef', 'arc')).toBe('https://explorer.arc.io/address/0xdef');
    expect(arcNetworkLabel('ARC')).toBe('Arc');
  });

  it('defaults to testnet when the chain is unknown — never silently to mainnet', () => {
    expect(arcExplorerTxUrl('0xabc')).toContain('explorer.testnet.arc.io');
    expect(arcNetworkLabel(null)).toBe('Arc Testnet');
  });
});
