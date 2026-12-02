import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { setNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import {
  deployContract,
  submitCallTx,
  type DeployedContract,
} from '@midnight-ntwrk/midnight-js-contracts';
import type { ContractAddress } from '@midnight-ntwrk/midnight-js-protocol/compact-runtime';
import {
  type EnvironmentConfiguration,
  waitForFunds,
  TEST_MNEMONIC,
} from '@midnight-ntwrk/testkit-js';
import pino from 'pino';
import { firstValueFrom, throwError } from 'rxjs';
import { filter, take, tap, timeout } from 'rxjs/operators';

import { getConfig } from '../config.js';
import {
  MidnightWalletProvider,
  syncWallet,
  type WalletSecret,
} from '../wallet.js';
import { buildProviders, type HelloWorldProviders } from '../providers.js';
import {
  CompiledHelloWorldContract,
  Contract,
  ledger,
  zkConfigPath,
} from '../../contracts/index.js';

// Required for GraphQL subscriptions in Node.js
// @ts-expect-error WebSocket global assignment for apollo
globalThis.WebSocket = WebSocket;

process.on('unhandledRejection', (reason, promise) => {
  console.error('UNHANDLED REJECTION:', reason);
  console.error('Promise:', promise);
});

process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err);
});

const ALICE_LOCAL_SEED =
  '0000000000000000000000000000000000000000000000000000000000000001';
const PRIVATE_STATE_ID = 'AlicePrivateHWState';

const logger = pino({
  level: process.env['LOG_LEVEL'] ?? 'info',
  transport: { target: 'pino-pretty' },
});

const network = process.env['MIDNIGHT_NETWORK'] ?? 'local';

function resolveSecret(net: string): WalletSecret {
  if (net === 'local') return { kind: 'mnemonic', value: TEST_MNEMONIC };

  const upper = net.toUpperCase();
  const mnemonicEnv = `MIDNIGHT_${upper}_MNEMONIC`;
  const seedEnv = `MIDNIGHT_${upper}_SEED`;
  const mnemonic = process.env[mnemonicEnv]?.trim().replace(/\s+/g, ' ');
  const seedHex = process.env[seedEnv]?.trim();

  if (mnemonic && seedHex) {
    throw new Error(
      `Set only one of ${mnemonicEnv} or ${seedEnv} (both are defined).`,
    );
  }
  if (mnemonic) {
    return { kind: 'mnemonic', value: mnemonic };
  }
  if (seedHex) {
    if (!/^[0-9a-fA-F]+$/.test(seedHex) || seedHex.length % 2 !== 0) {
      throw new Error(
        `${seedEnv} must be a hex string of even length (no 0x prefix).`,
      );
    }
    return { kind: 'seed', value: seedHex };
  }
  throw new Error(
    `Either ${mnemonicEnv} or ${seedEnv} is required for network '${net}'. ` +
      `Set one in .env.${net} or the shell.`,
  );
}

describe(`Hello World Contract (${network})`, () => {
  let wallet: MidnightWalletProvider;
  let providers: HelloWorldProviders;
  let contractAddress: ContractAddress;

  const config = getConfig();
  const secret = resolveSecret(network);
  const isRemote = network !== 'local';
  const syncTimeoutMs = Number(
    process.env['MIDNIGHT_SYNC_TIMEOUT_MS'] ??
      (isRemote ? 60 * 60_000 : 10 * 60_000),
  );

  async function queryLedger(p: HelloWorldProviders) {
    const state = await p.publicDataProvider.queryContractState(contractAddress);
    expect(state).not.toBeNull();
    return ledger(state!.data);
  }

  beforeAll(async () => {
    setNetworkId(config.networkId);

    const envConfig: EnvironmentConfiguration = {
      walletNetworkId: config.networkId,
      networkId: config.networkId,
      indexer: config.indexer,
      indexerWS: config.indexerWS,
      node: config.node,
      nodeWS: config.nodeWS,
      faucet: config.faucet,
      proofServer: config.proofServer,
    };

    wallet = await MidnightWalletProvider.build(logger, envConfig, secret);
    await wallet.start();
    await syncWallet(logger, wallet.wallet, syncTimeoutMs);

    if (isRemote) {
      // NIGHT→DUST registration. Seed is pre-funded via the faucet page; idempotent.
      const nightBalance = await waitForFunds(
        wallet.wallet,
        envConfig,
        false,
        wallet.unshieldedKeystore,
      );
      logger.info(`Wallet NIGHT balance on '${network}': ${nightBalance}`);
    } else {
      // Local network: wait for at least 10 spendable DUST coins to be available.
      // On a fresh devnet, syncWallet completes but wallet has 0 DUST coins.
      // Deployment needs enough DUST for transaction fees.
      const dustTimeoutMs = Number(process.env['WAIT_FOR_DUST_TIMEOUT_MS'] ?? 300_000);
      const minCoins = Number(process.env['WAIT_FOR_DUST_MIN_COINS'] ?? 10);
      logger.info(`Waiting for ≥${minCoins} DUST coins on local network (timeout ${dustTimeoutMs}ms)...`);
      await firstValueFrom(
        wallet.wallet.state().pipe(
          tap((s) =>
            logger.info(
              `dust: ${s.dust.availableCoins.length} coin(s), shielded: ${s.shielded.balance?.(new Date()) ?? 'N/A'} STAR`,
            ),
          ),
          filter((s) => s.dust.availableCoins.length >= minCoins),
          take(1),
          timeout({
            each: dustTimeoutMs,
            with: () =>
              throwError(() => new Error(`No spendable DUST coin within ${dustTimeoutMs}ms`)),
          }),
        ),
      );
      logger.info('DUST ready for local network');

      // Wait for node to produce enough blocks for coins to mature
      const nodeHeightTimeoutMs = Number(process.env['WAIT_FOR_NODE_HEIGHT_TIMEOUT_MS'] ?? 120_000);
      const minHeight = Number(process.env['WAIT_FOR_NODE_MIN_HEIGHT'] ?? 10);
      logger.info(`Waiting for node height ≥${minHeight} (timeout ${nodeHeightTimeoutMs}ms)...`);
      const startTime = Date.now();
      while (Date.now() - startTime < nodeHeightTimeoutMs) {
        try {
          const res = await fetch(config.node, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'chain_getHeader', params: [], id: 1 }),
          });
          const data = await res.json();
          const height = data.result?.number ?? 0;
          logger.info(`Node height: ${height}`);
          if (height >= minHeight) {
            logger.info(`Node reached height ${height} ≥ ${minHeight}`);
            break;
          }
        } catch (e) {
          logger.debug(`Height check failed: ${e}`);
        }
        await new Promise(r => setTimeout(r, 2000));
      }
      logger.info('Node height ready');
    }

    providers = buildProviders(wallet, zkConfigPath, config);
    logger.info(`Providers initialized on '${network}'. Ready to test!`);
  });

  afterAll(async () => {
    if (wallet) {
      logger.info('Stopping wallet...');
      await wallet.stop();
    }
  });

  it('Deploys the contract', async () => {
    logger.info(`Creating private state...`);

    const deployed: DeployedContract<Contract> =
      await (deployContract<Contract>)(providers, {
        compiledContract: CompiledHelloWorldContract,
        privateStateId: PRIVATE_STATE_ID,
        initialPrivateState: {},
      });

    logger.info(`Setting the contract address...`);
    contractAddress = deployed.deployTxData.public.contractAddress;
    logger.info(`Contract deployed at: ${contractAddress}`);
    expect(contractAddress).toBeDefined();
    expect(contractAddress.length).toBeGreaterThan(0);

    const state = await queryLedger(providers);
    expect(state.message).toEqual('');
  });

  it('Stores Hello World!', async () => {
    const message = 'Hello World!';

    await (submitCallTx<Contract, 'storeMessage'>)(providers, {
      compiledContract: CompiledHelloWorldContract,
      contractAddress,
      privateStateId: PRIVATE_STATE_ID,
      circuitId: 'storeMessage',
      args: [message],
    });

    const state = await queryLedger(providers);
    expect(state.message).toEqual(message);
  });

  it('Creates escrow', async () => {
    await (submitCallTx<Contract, 'createEscrow'>)(providers, {
      compiledContract: CompiledHelloWorldContract,
      contractAddress,
      circuitId: 'createEscrow',
    });
    const state = await queryLedger(providers);
    expect(state.escrowCreated).toBe(true);
    expect(state.escrowReleased).toBe(false);
    expect(state.escrowRefunded).toBe(false);
  });

  it('Releases escrow', async () => {
    await (submitCallTx<Contract, 'releaseEscrow'>)(providers, {
      compiledContract: CompiledHelloWorldContract,
      contractAddress,
      circuitId: 'releaseEscrow',
    });
    const state = await queryLedger(providers);
    expect(state.escrowReleased).toBe(true);
    expect(state.escrowCreated).toBe(false);
  });

  it('Refunds escrow', async () => {
    await (submitCallTx<Contract, 'createEscrow'>)(providers, {
      compiledContract: CompiledHelloWorldContract,
      contractAddress,
      circuitId: 'createEscrow',
    });
    await (submitCallTx<Contract, 'refundEscrow'>)(providers, {
      compiledContract: CompiledHelloWorldContract,
      contractAddress,
      circuitId: 'refundEscrow',
    });
    const state = await queryLedger(providers);
    expect(state.escrowRefunded).toBe(true);
    expect(state.escrowCreated).toBe(false);
  });

});