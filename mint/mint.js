'use strict';

const networks = {
  mainnet: { id: '0x1237', name: 'Robinhood Chain', rpc: 'https://rpc.mainnet.chain.robinhood.com', explorer: 'https://robinhoodchain.blockscout.com' },
  testnet: { id: '0xb626', name: 'Robinhood Chain Testnet', rpc: 'https://rpc.testnet.chain.robinhood.com', explorer: 'https://explorer.testnet.chain.robinhood.com' },
};
const config = window.DUNE_MINT;
const network = networks[config.network];
const selectors = window.DUNE_MINT_SELECTORS;
const contract = config.contractAddress;
const rpcUrl = config.rpcUrl || network?.rpc;
const zeroAddress = '0x' + '0'.repeat(40);
const isAddress = value => typeof value === 'string' && /^0x[\da-f]{40}$/i.test(value) && value.toLowerCase() !== zeroAddress;
const configured = Boolean(network && isAddress(contract) && selectors);
const revealSelector = config.contractVersion === 'reveal' ? selectors?.revealed : undefined;
const caps = { free: 3444, paid: 2111 };
const totalSupply = caps.free + caps.paid;
const price = 170000000000000n;
const formatCount = new Intl.NumberFormat('en-US');
const $ = id => document.getElementById(id);
const quantities = [...document.querySelectorAll('[data-quantity]')];
const dialogs = new Map();
const walletPicker = $('wallet-picker');
const connectButton = $('connect');
const mintButton = $('mint-action');
let quantity = 1;
let provider;
let account;
let chain;
let mintState;
let busy = false;
let connecting = false;
let pending;
let responseVersion = 0;
let providerEpoch = 0;
let revealed = false;
let checkingReveal = false;

function formatETH(wei) {
  const digits = wei.toString().padStart(19, '0');
  const decimal = digits.slice(-18).replace(/0+$/, '');
  return digits.slice(0, -18) + (decimal ? '.' + decimal : '') + ' ETH';
}

function notice(message, tone = '') {
  $('status').textContent = message;
  $('status').dataset.tone = tone;
}

function quoteMint(state, amount, { previewWhenClosed = false } = {}) {
  const closed = state && !state.freeOpen && !state.paidOpen;
  const free = !state || (state.free > 0 && !state.claimed && (state.freeOpen || (previewWhenClosed && closed)));
  const paid = amount - Number(free);
  let issue = '';
  if (closed) {
    issue = 'Mint closed';
  } else if (state && paid > 0) {
    if (state.paid === 0) issue = 'Paid supply sold out';
    else if (!state.paidOpen) issue = free ? 'Select 1 for the free mint' : 'Mint closed';
    else if (paid > state.paid) issue = 'Choose a smaller quantity';
  }
  return { free, paid, value: price * BigInt(paid), issue };
}

function render() {
  for (const option of quantities) {
    const value = Number(option.dataset.quantity);
    option.setAttribute('aria-pressed', String(value === quantity));
    option.disabled = busy;
  }
  $('pool-count').textContent = mintState ? `${formatCount.format(mintState.free)} free left` : `${formatCount.format(caps.free)} free NFTs`;
  $('reveal-note').hidden = !revealSelector || revealed;
  $('paid-count').hidden = !mintState;
  if (mintState) $('paid-count').textContent = `${formatCount.format(mintState.paid)} paid left`;
  const minted = mintState ? totalSupply - mintState.free - mintState.paid : undefined;
  const progress = $('mint-progress');
  const formattedSupply = formatCount.format(totalSupply);
  const formattedMinted = minted === undefined ? '—' : formatCount.format(minted);
  $('minted-count').textContent = `${formattedMinted} / ${formattedSupply}`;
  progress.value = minted ?? 0;
  progress.setAttribute('aria-valuetext', minted === undefined ? 'Minted count unavailable' : `${formattedMinted} of ${formattedSupply} minted`);
  const quote = quoteMint(mintState, quantity, { previewWhenClosed: true });
  const freeLabel = account && mintState?.freeOpen ? '1 free' : '1 free if eligible';
  $('quote').textContent = quote.free ? freeLabel + (quote.paid ? ` + ${quote.paid} paid` : '') : `${quote.paid} paid`;
  $('total').textContent = formatETH(quote.value);
  const saleState = $('sale-state');
  const live = Boolean(mintState && ((mintState.free > 0 && mintState.freeOpen) || (mintState.paid > 0 && mintState.paidOpen)));
  saleState.dataset.live = String(live);
  saleState.querySelector('b').textContent = live ? 'Mint live' : mintState ? 'Mint closed' : configured ? 'Awaiting status' : 'Preview';

  connectButton.textContent = account ? `${account.slice(0, 6)}…${account.slice(-4)}` : 'Connect wallet';
  connectButton.title = account || '';
  connectButton.disabled = connecting || busy;
  const unavailable = mintState && !live
    ? (mintState.free + mintState.paid === 0 ? 'Sold out' : 'Mint closed')
    : (account ? quote.issue : '');
  mintButton.disabled = busy || (!pending && (!configured || Boolean(unavailable) || Boolean(account && chain === network.id && !mintState)));
  mintButton.textContent = busy ? 'Checking transaction…' : pending ? 'Check transaction' : !configured ? 'Mint unavailable' : unavailable ||
    (!account ? 'Connect wallet to mint' : chain !== network.id ? `Switch to ${network.name}` : quantity === 1 && quote.free ? 'Mint 1 free Fennec' : `Mint ${quantity} · ${formatETH(quote.value)}`);
}

async function readRpc(method, params) {
  const response = await fetch(rpcUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('The network request failed.');
  const reply = await response.json();
  if (reply.error) throw new Error(reply.error.message);
  return reply.result;
}

async function readChain(method, params) {
  try {
    return await readRpc(method, params);
  } catch (error) {
    if (!provider || await provider.request({ method: 'eth_chainId' }) !== network.id) throw error;
    return provider.request({ method, params });
  }
}

function stateCall(address) {
  return { to: contract, data: selectors.mintState + (address || zeroAddress).slice(2).padStart(64, '0') };
}

function decodeState(hex) {
  if (typeof hex !== 'string' || !/^0x[\da-f]{384}$/i.test(hex)) throw new Error('The mint contract did not return its status.');
  const [free, paid, claimed, freeOpen, paidOpen, unitPrice] = hex.slice(2).match(/.{64}/g).map(word => BigInt('0x' + word));
  if (free > BigInt(caps.free) || paid > BigInt(caps.paid) || unitPrice !== price || [claimed, freeOpen, paidOpen].some(value => value > 1n)) {
    throw new Error('The deployed contract does not match this collection’s mint rules.');
  }
  return { free: Number(free), paid: Number(paid), claimed: !!claimed, freeOpen: !!freeOpen, paidOpen: !!paidOpen };
}

async function refresh() {
  if (!configured) return;
  updateReveal();
  const version = ++responseVersion;
  try {
    const current = decodeState(await readChain('eth_call', [stateCall(account), 'latest']));
    if (version !== responseVersion) return;
    mintState = current;
    if ($('status').dataset.tone === 'connectivity') notice('');
  } catch {
    if (version !== responseVersion) return;
    mintState = undefined;
    if (!busy && !pending && !['success', 'error'].includes($('status').dataset.tone)) {
      notice('Could not read the mint status. Try refreshing the page or connecting a wallet.', 'connectivity');
    }
  }
  render();
}

async function updateReveal() {
  if (!revealSelector || revealed || checkingReveal) return;
  checkingReveal = true;
  try {
    const result = await readChain('eth_call', [{ to: contract, data: revealSelector }, 'latest']);
    revealed = /^0x0{63}1$/i.test(result);
    $('reveal-note').hidden = revealed;
  } catch {
    // Keep the pre-reveal notice visible while the reveal status is unavailable.
  } finally {
    checkingReveal = false;
  }
}

function setAccount(activeAccount) {
  const next = isAddress(activeAccount) ? activeAccount : undefined;
  if (account === next) return;
  account = next;
  mintState = undefined;
  responseVersion++;
  render();
}

async function attachWallet(nextProvider) {
  if (connecting) return;
  connecting = true;
  render();
  try {
    const accounts = await nextProvider.request({ method: 'eth_requestAccounts' });
    if (!accounts?.length) throw new Error('Choose an account in your wallet.');
    const walletChain = await nextProvider.request({ method: 'eth_chainId' });
    const attachment = ++providerEpoch;
    provider = nextProvider;
    chain = walletChain;
    setAccount(accounts[0]);
    nextProvider.on?.('accountsChanged', accounts => {
      if (attachment !== providerEpoch) return;
      setAccount(accounts?.[0]);
      refresh();
    });
    nextProvider.on?.('chainChanged', newChain => {
      if (attachment !== providerEpoch) return;
      chain = newChain;
      render();
      refresh();
    });
    nextProvider.on?.('disconnect', () => {
      if (attachment !== providerEpoch) return;
      setAccount(undefined);
      refresh();
    });
    notice(configured ? 'Wallet connected.' : 'Wallet connected. The mint contract is not connected yet.');
    await refresh();
  } catch (error) {
    notice(error.code === 4001 ? 'Wallet connection cancelled.' : 'Could not connect to the wallet.', 'error');
  } finally {
    connecting = false;
    render();
  }
}

function chooseWallet() {
  const discovered = [...dialogs.values()];
  if (!discovered.length && window.ethereum) discovered.push({ name: 'Browser wallet', provider: window.ethereum });
  if (!discovered.length) {
    notice('Open this page in a browser with an Ethereum-compatible wallet.', 'error');
  } else if (discovered.length === 1) {
    attachWallet(discovered[0].provider);
  } else {
    const options = $('wallet-options');
    options.replaceChildren();
    for (const wallet of discovered) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button outline';
      button.textContent = wallet.name;
      button.addEventListener('click', () => {
        walletPicker.close();
        attachWallet(wallet.provider);
      });
      options.append(button);
    }
    walletPicker.showModal();
  }
}

async function ensureNetwork(wallet) {
  const current = await wallet.request({ method: 'eth_chainId' });
  if (current === network.id) return;
  const params = [{ chainId: network.id }];
  try {
    await wallet.request({ method: 'wallet_switchEthereumChain', params });
  } catch (error) {
    if (error.code !== 4902) throw error;
    await wallet.request({ method: 'wallet_addEthereumChain', params: [{
      chainId: network.id, chainName: network.name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: [network.rpc], blockExplorerUrls: [network.explorer],
    }] });
    await wallet.request({ method: 'wallet_switchEthereumChain', params });
  }
}

async function confirmPending() {
  for (let attempt = 0; attempt < 12; attempt++) {
    let receipt;
    try {
      receipt = await readChain('eth_getTransactionReceipt', [pending]);
    } catch {
      notice('Transaction submitted. Check the explorer or retry the status check.', 'connectivity');
      return;
    }
    if (receipt) {
      notice(receipt.status === '0x1' ? 'Mint confirmed. Check your Fennecs in your wallet.' : 'The transaction reverted. Check the explorer for details.', receipt.status === '0x1' ? 'success' : 'error');
      pending = undefined;
      await refresh();
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 2500));
  }
  notice('Transaction is still pending. Check the explorer or retry the status check.');
}

async function mint() {
  if (busy || connecting || !configured) return;
  if (!account && !pending) {
    chooseWallet();
    return;
  }
  busy = true;
  render();
  try {
    if (pending) {
      await confirmPending();
      return;
    }
    const wallet = provider;
    const wasWrongChain = chain !== network.id;
    await ensureNetwork(wallet);
    chain = await wallet.request({ method: 'eth_chainId' });
    if (chain !== network.id) throw new Error('Switch to the configured Robinhood Chain network.');
    if (wasWrongChain) {
      notice('Network connected. Review the total and choose Mint to continue.');
      await refresh();
      return;
    }
    const from = account;
    const amount = quantity;
    const displayed = quoteMint(mintState, amount, { previewWhenClosed: true });
    const state = decodeState(await wallet.request({ method: 'eth_call', params: [stateCall(from), 'latest'] }));
    const quote = quoteMint(state, amount);
    if (account === from) mintState = state;
    if (quote.issue) throw new Error(quote.issue + '.');
    if (quote.free !== displayed.free) {
      notice('Your free mint eligibility changed. Review the updated total before continuing.');
      return;
    }
    const word = value => value.toString(16).padStart(64, '0');
    const data = selectors.mint + word(amount) + word(Number(quote.free));
    const transaction = { from, to: contract, data, value: '0x' + quote.value.toString(16) };
    await wallet.request({ method: 'eth_estimateGas', params: [transaction] });
    if (wallet !== provider || account !== from || await wallet.request({ method: 'eth_chainId' }) !== network.id) {
      throw new Error('The wallet or network changed. Review the selection and try again.');
    }
    notice('Review and confirm the mint in your wallet.');
    const hash = await wallet.request({ method: 'eth_sendTransaction', params: [transaction] });
    if (typeof hash !== 'string' || !/^0x[\da-f]{64}$/i.test(hash)) throw new Error('The wallet did not return a transaction ID.');
    pending = hash;
    const link = $('transaction');
    link.href = `${network.explorer}/tx/${hash}`;
    link.hidden = false;
    notice('Transaction submitted. Waiting for confirmation…');
    await confirmPending();
  } catch (error) {
    const message = error.code === 4001 ? 'Transaction cancelled in your wallet.' : String(error.message || 'The mint could not complete.');
    notice(message.length < 185 ? message : 'The mint could not complete. Check your wallet and try again.', 'error');
    await refresh();
  } finally {
    busy = false;
    render();
  }
}

window.addEventListener('eip6963:announceProvider', ({ detail }) => {
  if (!detail?.info?.uuid || typeof detail.provider?.request !== 'function') return;
  dialogs.set(detail.info.uuid, { name: detail.info.name || 'Browser wallet', provider: detail.provider });
});
window.dispatchEvent(new Event('eip6963:requestProvider'));
for (const option of quantities) option.addEventListener('click', () => { quantity = Number(option.dataset.quantity); render(); });
connectButton.addEventListener('click', chooseWallet);
mintButton.addEventListener('click', mint);
if (network) {
  $('network-name').textContent = network.name;
  $('stats-network').textContent = network.name;
}
if (configured) {
  const link = $('contract-link');
  link.href = `${network.explorer}/address/${contract}`;
  link.hidden = false;
  notice('Loading mint status…');
  refresh().then(() => { if ($('status').textContent === 'Loading mint status…') notice(''); });
  const updateWhenVisible = () => { if (!busy && !document.hidden) refresh(); };
  document.addEventListener('visibilitychange', updateWhenVisible);
  setInterval(updateWhenVisible, 30000);
}
render();
