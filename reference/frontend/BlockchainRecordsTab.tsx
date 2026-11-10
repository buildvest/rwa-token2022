/*
 * REFERENCE EXTRACT — BuildVest private React frontend.
 * Shown for review only; NOT compiled in this repository. Lightly trimmed from
 * a larger file (surrounding page code omitted). § and INV/T-numbers refer to
 * internal design docs. Copyright (c) BuildVest. All rights reserved.
 */

// Extracted from src/domains/investor/pages/InvestorAssetDetail.tsx
import { formatDate } from '../../../lib/utils/format';
import type { BlockchainActivityEvent, BlockchainRecord, MintState } from './types';
import {
  solanaClusterLabel,
  solanaExplorerAddressUrl,
  solanaExplorerTxUrl,
  solscanTokenUrl,
} from './solana-explorer';

interface BlockchainRecordsTabProps {
  record?: BlockchainRecord;
  activity?: BlockchainActivityEvent[];
  isLoading: boolean;
}

const MINT_STATE_LABEL: Record<MintState, string> = {
  NOT_CREATED: 'Not yet created',
  MINT_CREATED: 'Mint created — supply 0',
  DISTRIBUTING: 'Distribution in progress',
  TGE_COMPLETE: 'TGE complete',
  FULLY_BURNT: 'Fully burnt',
  CLOSED: 'Mint closed — rent recovered',
};

const MINT_STATE_CLASS: Record<MintState, string> = {
  NOT_CREATED: 'text-gray-600',
  MINT_CREATED: 'text-blue-600',
  DISTRIBUTING: 'text-amber-600',
  TGE_COMPLETE: 'text-green-600',
  FULLY_BURNT: 'text-gray-500',
  CLOSED: 'text-gray-500',
};

/** Human label for a raw OnchainOpType. Unknown values fall through as-is. */
const OP_LABEL: Record<string, string> = {
  CREATE_MINT: 'Mint created',
  CREATE_ATA: 'Token account created',
  MINT_TO: 'Tokens minted',
  TRANSFER: 'Transfer',
  BURN: 'Burn',
  FREEZE: 'Freeze',
  THAW: 'Thaw',
  CLOSE_ACCOUNT: 'Account closed',
  CLOSE_MINT: 'Mint closed',
};

/**
 * INV-13 §E. Every value here comes from `GET /assets/:id/blockchain`.
 *
 * This tab previously rendered a **fabricated** mint address, ticker, supply,
 * TGE date and activity list whenever the API shape did not match — which was
 * always, because the hook read `{ record, activity }` and the endpoint
 * returned a flat object. On a regulated product that is a misrepresentation,
 * so there are deliberately **no fallback values** below: absent data renders
 * an explicit empty state.
 */
export function BlockchainRecordsTab({
  record,
  activity,
  isLoading,
}: BlockchainRecordsTabProps) {
  if (isLoading) {
    return (
      <div className="card p-6">
        <div className="h-5 w-48 bg-gray-100 rounded animate-pulse mb-3" />
        <div className="h-4 w-full bg-gray-100 rounded animate-pulse" />
      </div>
    );
  }

  if (!record) {
    return (
      <div className="card p-6">
        <h3 className="text-lg font-bold text-gray-900 mb-2">
          Blockchain Records
        </h3>
        <p className="text-sm text-gray-600">
          Tokenization details are not available for this asset yet.
        </p>
      </div>
    );
  }

  const mintAddress = record.mintAddress;
  // After rent recovery the mint account is gone from the chain. The address
  // still belongs in the record — the asset really was issued under it — but
  // every explorer link to it now reads "account not found", so the closing
  // transaction becomes the thing worth linking to.
  const mintClosed = record.mintState === 'CLOSED';
  const events = activity ?? [];
  const supply = Number(record.totalTokenSupply);
  const sold = Number(record.tokensSold);
  const soldPct = supply > 0 ? Math.round((sold / supply) * 100) : 0;

  return (
    <div className="space-y-6">
      {/* Tokenization Overview */}
      <div className="bg-gradient-to-br from-blue-50 to-purple-50 rounded-xl border border-blue-100 p-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-4">
          <span className="text-sm font-semibold text-gray-900">Solana</span>
          <span className="text-gray-400">•</span>
          <span className="text-sm font-semibold text-gray-900">
            {record.tokenStandard}
          </span>
          <span className="text-gray-400">•</span>
          <span className="text-xs text-gray-500">{solanaClusterLabel()}</span>
        </div>
        <h2 className="text-2xl font-bold text-gray-900 mb-3">
          Tokenization Overview
        </h2>
        <p className="text-gray-600 mb-4">
          Ownership units for this asset are represented by on-chain tokens
          issued under the {record.tokenStandard} standard on Solana. Every
          value below is read from the chain or from BuildVest&apos;s recorded
          on-chain operations.
        </p>

        {record.mintState === 'MINT_CREATED' && (
          <p className="text-sm text-blue-800 bg-blue-100/70 border border-blue-200 rounded-lg p-3 mb-4">
            <strong>The token mint exists but no tokens have been issued.</strong>{' '}
            Supply is 0 until the Token Generation Event, which happens after
            the sale closes. Holdings are allocated then, not now.
          </p>
        )}

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-6">
          {[
            { label: 'Blockchain', value: 'Solana' },
            { label: 'Token Standard', value: record.tokenStandard },
            { label: 'Status', value: record.assetStatus },
            {
              label: 'Mint State',
              value: MINT_STATE_LABEL[record.mintState],
              valueClass: MINT_STATE_CLASS[record.mintState],
            },
          ].map((item) => (
            <div
              key={item.label}
              className="bg-white/70 backdrop-blur-sm rounded-lg p-3"
            >
              <p className="text-xs text-gray-500 mb-1">{item.label}</p>
              <p
                className={`font-semibold text-sm ${item.valueClass ?? 'text-gray-900'}`}
              >
                {item.value}
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* Asset Mint Details */}
      <div className="bg-white rounded-xl border border-gray-200 p-6">
        <h3 className="text-xl font-bold text-gray-900 mb-4">
          Asset Mint Details
        </h3>
        <div className="space-y-4">
          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div className="flex-1 min-w-0">
              <p className="text-sm text-gray-500 mb-1">Token Mint Address</p>
              {mintAddress ? (
                <>
                  <p className="font-mono text-sm text-gray-900 break-all">
                    {mintAddress}
                  </p>
                  {mintClosed && (
                    <p className="mt-1 text-xs text-gray-500">
                      Closed
                      {record.mintClosedAt
                        ? ` on ${formatDate(record.mintClosedAt, 'long')}`
                        : ''}{' '}
                      — the account no longer exists on-chain. This address is
                      the historical record of the token.
                    </p>
                  )}
                </>
              ) : (
                <p className="text-sm text-gray-500 italic">
                  Assigned when the token mint is created
                </p>
              )}
            </div>
            {mintAddress && (
              <button
                className="ml-3 p-2 hover:bg-gray-100 rounded-lg transition-colors"
                title="Copy address"
                type="button"
                onClick={() => void navigator.clipboard.writeText(mintAddress)}
              >
                <svg
                  className="w-5 h-5 text-gray-500"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                  />
                </svg>
              </button>
            )}
          </div>

          <div className="grid md:grid-cols-3 gap-4">
            {[
              { label: 'Token Symbol', value: record.tokenTicker ?? '—' },
              {
                label: 'Total Supply',
                value: supply.toLocaleString(),
              },
              {
                label: 'Tokens Minted',
                value: Number(record.totalTokensMinted).toLocaleString(),
              },
            ].map((item) => (
              <div key={item.label} className="p-3 bg-gray-50 rounded-lg">
                <p className="text-sm text-gray-500 mb-1">{item.label}</p>
                <p className="font-semibold text-gray-900">{item.value}</p>
              </div>
            ))}
          </div>

          <div className="grid md:grid-cols-2 gap-4">
            <div className="p-3 bg-gray-50 rounded-lg">
              <p className="text-sm text-gray-500 mb-1">Units Sold</p>
              <p className="font-semibold text-gray-900">
                {sold.toLocaleString()} ({soldPct}%)
              </p>
            </div>
            <div className="p-3 bg-gray-50 rounded-lg">
              <p className="text-sm text-gray-500 mb-1">TGE Date</p>
              <p className="font-semibold text-gray-900">
                {record.tgeCompletedAt
                  ? formatDate(record.tgeCompletedAt, 'long')
                  : 'Not yet held'}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* On-chain activity */}
      <div className="bg-white rounded-xl border border-gray-200 p-6">
        <h3 className="text-xl font-bold text-gray-900 mb-4">
          On-Chain Activity
        </h3>
        {events.length === 0 ? (
          <p className="text-sm text-gray-500 italic">
            No confirmed on-chain operations for this asset yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 border-b border-gray-200">
                  <th className="py-2 pr-4 font-medium">Event</th>
                  <th className="py-2 pr-4 font-medium">Date</th>
                  <th className="py-2 font-medium">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.id} className="border-b border-gray-100">
                    <td className="py-2 pr-4">
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-700">
                        {OP_LABEL[event.type] ?? event.type}
                      </span>
                    </td>
                    <td className="py-2 pr-4 text-gray-600 whitespace-nowrap">
                      {formatDate(event.occurredAt, 'long')}
                    </td>
                    <td className="py-2">
                      {event.signature ? (
                        <a
                          href={solanaExplorerTxUrl(event.signature)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-xs text-blue-600 hover:underline break-all"
                        >
                          {event.signature.slice(0, 16)}…
                        </a>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* External Verification */}
      <div className="bg-white rounded-xl border border-gray-200 p-6">
        <h3 className="text-xl font-bold text-gray-900 mb-4">
          External Verification
        </h3>
        <p className="text-gray-600 mb-6">
          {mintClosed
            ? 'This token reached the end of its life and its mint account was closed. The closing transaction is permanent and remains verifiable; the mint address itself no longer resolves.'
            : 'Verify these details independently on a public block explorer.'}
        </p>
        {mintAddress ? (
          <div className="flex flex-wrap gap-4">
            {[
              ...(mintClosed && record.mintCloseSignature
                ? [
                    {
                      label: 'View the closing transaction',
                      href: solanaExplorerTxUrl(record.mintCloseSignature),
                    },
                  ]
                : []),
              {
                label: 'View on Solana Explorer',
                href: solanaExplorerAddressUrl(mintAddress),
              },
              { label: 'View on Solscan', href: solscanTokenUrl(mintAddress) },
            ].map(({ label, href }) => (
              <a
                key={label}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center space-x-2 px-4 py-2 border border-gray-300 rounded-lg text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors"
              >
                <svg
                  className="w-5 h-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                  />
                </svg>
                <span>{label}</span>
              </a>
            ))}
          </div>
        ) : (
          <p className="text-sm text-gray-500 italic">
            Explorer links become available once the token mint is created.
          </p>
        )}
      </div>
    </div>
  );
}
