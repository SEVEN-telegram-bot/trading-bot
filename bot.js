const { Telegraf } = require('telegraf');
const { Connection, Keypair, VersionedTransaction, LAMPORTS_PER_SOL, PublicKey } = require('@solana/web3.js');
let bs58 = require('bs58');
if (bs58.default) bs58 = bs58.default;

const axios = require('axios');
const http = require('http');

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PRIVATE_KEYS_RAW = process.env.PRIVATE_KEY;
const PORT = process.env.PORT || 10000;

if (!BOT_TOKEN || !PRIVATE_KEYS_RAW) {
  console.error("هەڵە: کلیلەکان یان تۆکنی تێلێگرام دیارینەکراون!");
  process.exit(1);
}

const RPC_ENDPOINTS = [
  'https://solana-rpc.publicnode.com',
  'https://api.mainnet-beta.solana.com',
  'https://rpc.ankr.com/solana'
];

let currentRpcIdx = 0;
function getActiveConnection() {
  return new Connection(RPC_ENDPOINTS[currentRpcIdx], {
    commitment: 'confirmed',
    confirmTransactionInitialTimeout: 60000
  });
}

function switchRpc() {
  currentRpcIdx = (currentRpcIdx + 1) % RPC_ENDPOINTS.length;
}

http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.write('Raydium Direct Chart Engine Active.');
  res.end();
}).listen(PORT, () => {
  console.log(`Daemon active on port ${PORT}`);
});

const bot = new Telegraf(BOT_TOKEN);

const wallets = [];
const keysArray = PRIVATE_KEYS_RAW
  .split(/[\n,\r\s]+/)
  .map(k => k.trim())
  .filter(k => k.length > 30);

for (const key of keysArray) {
  try {
    const cleanKey = key.replace(/['"\[\]]/g, '').trim();
    wallets.push(Keypair.fromSecretKey(bs58.decode(cleanKey)));
  } catch (err) {
    console.error("هەڵە لە کلیلدا:", err.message);
  }
}

if (wallets.length === 0) {
  console.error("هیچ والێتێک نەدۆزرایەوە!");
  process.exit(1);
}

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

function getAssociatedTokenAddressSync(mint, owner) {
  const [address] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return address;
}

let isRunning24h = false;
let loopTimeoutId = null;
let tradeCount = 0;
let currentWalletIndex = 0;

async function safeGetBalance(pubkey) {
  for (let attempt = 0; attempt < RPC_ENDPOINTS.length; attempt++) {
    try {
      const conn = getActiveConnection();
      return await conn.getBalance(pubkey);
    } catch (err) {
      switchRpc();
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  return 0;
}

async function safeGetTokenBalance(walletPubkey, mintPubkeyStr) {
  for (let attempt = 0; attempt < RPC_ENDPOINTS.length; attempt++) {
    try {
      const conn = getActiveConnection();
      const response = await conn.getParsedTokenAccountsByOwner(walletPubkey, {
        mint: new PublicKey(mintPubkeyStr)
      });
      if (response.value.length === 0) return { rawAmount: '0', uiAmount: 0, tokenAccountPubkey: null };
      const tokenAccount = response.value[0].account.data.parsed.info.tokenAmount;
      return {
        rawAmount: tokenAccount.amount,
        uiAmount: tokenAccount.uiAmount || 0,
        tokenAccountPubkey: response.value[0].pubkey.toBase58()
      };
    } catch (err) {
      switchRpc();
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  return { rawAmount: '0', uiAmount: 0, tokenAccountPubkey: null };
}

// کڕینا ڕاستەوخۆ ل سەر Raydium API
async function executeBuy(wallet, outputMint, solAmount, existingTokenAccount) {
  const lamports = Math.floor(solAmount * LAMPORTS_PER_SOL);
  const outputAta = existingTokenAccount || getAssociatedTokenAddressSync(new PublicKey(outputMint), wallet.publicKey).toBase58();
  
  const quoteRes = await axios.get('https://transaction-v1.raydium.io/compute/swap-base-in', {
    params: {
      inputMint: SOL_MINT,
      outputMint: outputMint,
      amount: lamports,
      slippageBps: 500,
      txVersion: 'V0'
    },
    timeout: 15000
  });

  if (!quoteRes.data || !quoteRes.data.success) {
    throw new Error(quoteRes.data?.msg || 'Raydium Quote Error');
  }

  const swapRes = await axios.post('https://transaction-v1.raydium.io/transaction/swap-base-in', {
    computeUnitPriceMicroLamports: '100000',
    swapResponse: quoteRes.data,
    txVersion: 'V0',
    wallet: wallet.publicKey.toBase58(),
    wrapSol: true,
    unwrapSol: false,
    outputAccount: outputAta
  }, { timeout: 15000 });

  if (!swapRes.data || !swapRes.data.success || !swapRes.data.data?.length) {
    throw new Error(swapRes.data?.msg || 'Raydium Swap Build Error');
  }

  const swapBuf = Buffer.from(swapRes.data.data[0].transaction, 'base64');
  const tx = VersionedTransaction.deserialize(swapBuf);
  tx.sign([wallet]);

  const conn = getActiveConnection();
  return await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: true,
    maxRetries: 3
  });
}

// فرۆتنا ڕاستەوخۆ ل سەر Raydium API دگەل چارەسەرکرنا بنبڕ یا REQ_INPUT_ACCOUT_ERROR
async function executeSell(wallet, inputMint, tokenRawAmount, realInputAccount) {
  if (!realInputAccount) {
    throw new Error('ئەکاونتێ تۆکنی د والێتێ دا نەهاتە دیتن');
  }

  const sellQuote = await axios.get('https://transaction-v1.raydium.io/compute/swap-base-in', {
    params: {
      inputMint: inputMint,
      outputMint: SOL_MINT,
      amount: tokenRawAmount,
      slippageBps: 500,
      txVersion: 'V0'
    },
    timeout: 15000
  });

  if (!sellQuote.data || !sellQuote.data.success) {
    throw new Error(sellQuote.data?.msg || 'Raydium Sell Quote Error');
  }

  const swapRes = await axios.post('https://transaction-v1.raydium.io/transaction/swap-base-in', {
    computeUnitPriceMicroLamports: '100000',
    swapResponse: sellQuote.data,
    txVersion: 'V0',
    wallet: wallet.publicKey.toBase58(),
    wrapSol: false,
    unwrapSol: true,
    inputAccount: realInputAccount
  }, { timeout: 15000 });

  if (!swapRes.data || !swapRes.data.success || !swapRes.data.data?.length) {
    throw new Error(swapRes.data?.msg || 'Raydium Sell Build Error');
  }

  const swapBuf = Buffer.from(swapRes.data.data[0].transaction, 'base64');
  const tx = VersionedTransaction.deserialize(swapBuf);
  tx.sign([wallet]);

  const conn = getActiveConnection();
  const txid = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: true,
    maxRetries: 3
  });

  const outAmount = sellQuote.data.data?.outputAmount || 0;
  return {
    txid,
    solGained: (Number(outAmount) / LAMPORTS_PER_SOL).toFixed(4)
  };
}

bot.start((ctx) => {
  let msg = `⚙️ **بۆتی چارتی سروشتی (ڕاستەوخۆ ل سەر Raydium)**\n\nوالێتەکان: *${wallets.length}*\n• سیستەم: ٦٥٪ کڕین و ٣٥٪ فرۆتن بۆ پاراستنا هاوسەنگی و سەوزکردنا چارت.\n\n`;
  wallets.forEach((w, i) => {
    msg += `${i + 1}. \`${w.publicKey.toBase58()}\`\n`;
  });
  ctx.reply(msg, { parse_mode: 'Markdown' });
});

bot.command('balance', async (ctx) => {
  try {
    const ca = 'Ho3DNyGDTuKoFdA1bd6obE9xaL4RuStHUW1eLpodHS53';
    let msg = `📊 **باڵانسی ئێستای والێتەکان:**\n\n`;
    for (let i = 0; i < wallets.length; i++) {
      const bSol = await safeGetBalance(wallets[i].publicKey);
      const bToken = await safeGetTokenBalance(wallets[i].publicKey, ca);
      msg += `والێت ${i + 1}:\n• SOL: ${(bSol / LAMPORTS_PER_SOL).toFixed(4)}\n• SEVEN: ${bToken.uiAmount.toFixed(2)}\n\n`;
    }
    ctx.reply(msg, { parse_mode: 'Markdown' });
  } catch (error) {
    ctx.reply(`هەڵە لە باڵانس: ${error.message}`);
  }
});

bot.command('start_smart', async (ctx) => {
  const args = ctx.message.text.split(' ');
  const ca = args[1] || 'Ho3DNyGDTuKoFdA1bd6obE9xaL4RuStHUW1eLpodHS53';

  if (isRunning24h) {
    return ctx.reply('⚠️ بۆتەکە پێشتر چالاک کراوە.');
  }

  isRunning24h = true;
  tradeCount = 0;

  ctx.reply(`🚀 **سیستەمی چارتی سروشتی (کڕین و فرۆتنا هاوسەنگ) دەستی پێکرد!**\n\n• تایبەتمەندی: کڕین و فرۆتن ل سەر Raydium ب شێوەیەکێ هاوسەنگ دا باڵانس نەسوتێت.\n• ماوەی نێوان ئۆردەرەکان: ١ بۆ ٣ خولەک بە شێوەی هەڕەمەکی.\n• ڕاگرتن: /stop`);

  const runLoop = async () => {
    if (!isRunning24h) return;

    tradeCount++;
    const currentLoop = tradeCount;

    const activeWalletIdx = currentWalletIndex;
    currentWalletIndex = (currentWalletIndex + 1) % wallets.length;

    const activeWallet = wallets[activeWalletIdx];
    const shortAddr = `${activeWallet.publicKey.toBase58().slice(0, 4)}...${activeWallet.publicKey.toBase58().slice(-4)}`;

    try {
      const solBal = await safeGetBalance(activeWallet.publicKey);
      const tokenBal = await safeGetTokenBalance(activeWallet.publicKey, ca);

      // هاوسەنگیا ٦٥٪ کڕین و ٣٥٪ فرۆتن
      let action = 'BUY';
      if ((solBal < 0.05 * LAMPORTS_PER_SOL && tokenBal.uiAmount > 10) || (Math.random() < 0.35 && tokenBal.uiAmount > 15)) {
        action = 'SELL';
      }

      if (action === 'BUY' && solBal > 0.015 * LAMPORTS_PER_SOL) {
        const buySol = parseFloat((Math.random() * (0.016 - 0.007) + 0.007).toFixed(5));
        const txid = await executeBuy(activeWallet, ca, buySol, tokenBal.tokenAccountPubkey);
        ctx.reply(`🟢 [خولی #${currentLoop} | والێت ${activeWalletIdx + 1} (${shortAddr})]\nکڕینی سەوزکردنی چارت ئەنجامدرا (~${buySol} SOL):\nhttps://solscan.io/tx/${txid}`);
      } else if (tokenBal.uiAmount > 5 && tokenBal.tokenAccountPubkey) {
        const sellFraction = (Math.random() * (0.18 - 0.08) + 0.08);
        const sellRaw = Math.floor(Number(tokenBal.rawAmount) * sellFraction).toString();
        const res = await executeSell(activeWallet, ca, sellRaw, tokenBal.tokenAccountPubkey);
        ctx.reply(`🔴 [خولی #${currentLoop} | والێت ${activeWalletIdx + 1} (${shortAddr})]\nفرۆشتنی باڵانس ئەنجامدرا (+${res.solGained} SOL گەڕایەوە):\nhttps://solscan.io/tx/${res.txid}`);
      }

    } catch (err) {
      const detail = err.response && err.response.data ? JSON.stringify(err.response.data) : err.message;
      console.error(detail);
      ctx.reply(`⚠️ ئاگاداری لە خولی #${currentLoop}: ${detail}`);
    }

    if (isRunning24h) {
      const nextDelay = Math.floor(Math.random() * (190000 - 75000)) + 75000;
      const mins = (nextDelay / 60000).toFixed(1);
      ctx.reply(`⏳ جووڵەی داهاتوو (#${currentLoop + 1}) دوای ${mins} خولەک ئەنجام دەدرێت.`);
      loopTimeoutId = setTimeout(runLoop, nextDelay);
    }
  };

  runLoop();
});

bot.command('stop', (ctx) => {
  if (isRunning24h) {
    isRunning24h = false;
    if (loopTimeoutId) clearTimeout(loopTimeoutId);
    loopTimeoutId = null;
    ctx.reply(`🛑 بۆت ڕاگیرا.\nکۆی جووڵەکان: ${tradeCount}`);
  } else {
    ctx.reply('بۆت ناچالاکە.');
  }
});

bot.launch();
console.log('Raydium Direct Chart Engine operational.');
