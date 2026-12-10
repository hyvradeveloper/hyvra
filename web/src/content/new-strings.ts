/**
 * Every visible string the wiring adds. Nothing else in src/views may add visible text (copy.test.ts).
 * Each line is pending team OK and is listed in docs/reviews/site-copy-notes.md under "New strings".
 */
export const S = {
  // states
  loading: "Loading…", // pending team OK
  empty: "Nothing here yet.", // pending team OK
  errorPrefix: "Something went wrong. Code:", // pending team OK
  offline: "You are offline. Money actions are paused until you reconnect.", // pending team OK
  retry: "Try again", // pending team OK
  unavailable: "This is not available yet.", // pending team OK
  notOffered: "Not offered", // pending team OK
  // auth gate
  gateTitle: "Sign in to your account", // pending team OK
  gateBody: "Use your passkey. No password is needed.", // pending team OK
  gateSignIn: "Sign in with passkey", // pending team OK
  gateRegister: "Create an account with a passkey", // pending team OK
  signOut: "Sign out", // pending team OK
  passkeyCancelled: "The passkey request was cancelled.", // pending team OK
  // signing
  signing: "Confirm with your passkey…", // pending team OK
  pending: "Pending", // pending team OK
  filled: "Filled", // pending team OK
  refunded: "Refunded", // pending team OK
  failed: "Failed", // pending team OK
  refundAvailable: "Refund available", // pending team OK
  refundButton: "Refund", // pending team OK
  youPayGas: "Gas is not sponsored right now. You pay the network fee.", // pending team OK
  reloadsPaused: "Reloads are paused:", // pending team OK
  quoteButton: "Get a quote", // pending team OK
  quoteAmount: "Amount", // pending team OK
  quoteFee: "Fee", // pending team OK
  quoteTotal: "Total", // pending team OK
  quoteCardFee: "Card top-up fee", // pending team OK (BACKLOG 108)
  quoteNetworkFee: "Card network fee", // pending team OK (BACKLOG 108)
  quoteOnCard: "Amount on card", // pending team OK (BACKLOG 108)
  quoteRelayFee: "Bridge fee (Relay)", // pending team OK (BACKLOG 111)
  usd: "USD", // pending team OK (BACKLOG 108)
  confirmReload: "Confirm reload", // pending team OK
  // account
  accountAddress: "Address", // pending team OK
  copy: "Copy", // pending team OK
  copied: "Copied", // pending team OK
  fundOwn: "Your Elysium address", // pending team OK
  fundRelay: "Relay from HyperEVM", // pending team OK
  fundSwap: "Swap HYPE or kHYPE", // pending team OK
  lookup: "Look up", // pending team OK
  resolved: "Recipient found:", // pending team OK
  selfPay: "You cannot pay your own account number.", // pending team OK
  recipientNotFound: "No Hyvra account has that number.", // pending team OK
  lookupFirst: "Look up the recipient first.", // pending team OK
  badAmount: "Enter an amount of at least 0.01 with at most two decimal places.", // pending team OK
  claimNumber: "Get your account number", // pending team OK
  settingsUnavailable: "Saving preferences is not available yet.", // pending team OK
  // card
  getCard: "Get your card", // pending team OK
  showDetails: "Show card details", // pending team OK
  hideDetails: "Hide card details", // pending team OK
  cardNumber: "Card number", // pending team OK (BACKLOG 108)
  cardExpiry: "Expiry", // pending team OK (BACKLOG 108)
  cardCvv: "CVV", // pending team OK (BACKLOG 108)
  cardTypeLabel: "Card type", // pending team OK (BACKLOG 108)
  cardTypeOnline: "Mastercard online", // pending team OK (BACKLOG 108)
  cardTypeApplePay: "Mastercard with Apple Pay", // pending team OK (BACKLOG 108)
  cardCodeTitle: "Card code", // pending team OK (BACKLOG 108)
  cardCodeHelp: "Codes for online payments and Apple Pay show here, not by email.", // pending team OK (BACKLOG 108)
  cardCodeRefresh: "Get latest code", // pending team OK (BACKLOG 108)
  cardCodeApplePay: "Get Apple Pay code", // pending team OK (BACKLOG 108)
  cardCodeNone: "No new codes yet. Try again after your payment asks for one.", // pending team OK (BACKLOG 108)
  cardCodeOffline: "You are offline. Reconnect to get a code.", // pending team OK (BACKLOG 108)
  cardCodeReceived: "Received", // pending team OK (BACKLOG 108)
  frozenCard: "Your card is frozen.", // pending team OK
  cardActive: "Your card is active.", // pending team OK
  autoSet: "Save policy", // pending team OK
  autoClear: "Turn off auto-reload", // pending team OK
  autoOverCap: "Limits cannot exceed the program caps shown on the status page.", // pending team OK
  // direct card pay (issue fee design 9): {name} is filled by fill() with the server's numbers, never an estimate
  payIssueFee: "Card issue fee (izipay): {amount} USD", // pending team OK (issue fee design 9)
  payRelayFee: "Relay bridge fee: {amount} USDC", // pending team OK (issue fee design 9)
  payTotal: "You pay: {amount} USDC from your Hyvra account", // pending team OK (issue fee design 9)
  payDirectNote: "Paid from your own account through Relay, straight to the card provider. Hyvra does not hold it.", // pending team OK (issue fee design 9)
  payWithin: "Pay within {time}", // pending team OK (issue fee design 9)
  payButton: "Pay {amount} USDC", // pending team OK (issue fee design 9)
  topupOnCard: "On your card: {amount} USD", // pending team OK (issue fee design 9)
  topupIzipayFee: "izipay fee ({pct}%): {amount} USD", // pending team OK (issue fee design 9)
  topupNetworkFee: "izipay network fee: {amount} USD", // pending team OK (issue fee design 9)
  topupHyvraFee: "Hyvra fee ({pct}%): {amount} USDC", // pending team OK (issue fee design 9)
  topupAmount: "Top-up (izipay): {amount} USD", // pending team OK (issue fee step 12: the built top-up's invoice line)
  topupMin: "The smallest top-up is 5 USD. The Relay and Hyvra fees are added on top.", // pending team OK (issue fee design 9)
  topupEta: "Top-ups arrive in about 1 to 3 min after the bridge.", // pending team OK (issue fee design 9)
  topupPending: "Your previous card payment is still pending.", // pending team OK (issue fee design 9)
  payWaiting: "Waiting for your payment", // pending team OK (issue fee design 9)
  paySent: "Payment sent. Bridging through Relay.", // pending team OK (issue fee design 9)
  payIssuing: "Paid. izipay is issuing your card (about 1 to 2 min).", // pending team OK (issue fee design 9)
  payCrediting: "Paid. Waiting for izipay to credit your card.", // pending team OK (issue fee design 9)
  payDone: "Done", // pending team OK (issue fee design 9)
  payRefunded: "Relay returned the USDC to your account. You can start again.", // pending team OK (issue fee design 9)
  payNothingMoved: "Nothing moved. Try again.", // pending team OK (issue fee design 9)
  payExpired: "The invoice expired. Nothing was paid; start again.", // pending team OK (issue fee design 9)
  payReview: "We are checking the outcome of this payment. Do not make another payment.", // pending team OK (issue fee design 9)
  paySupportId: "Support id {id}", // pending team OK (issue fee design 9)
  autoReloadOff: "Auto-reload is not available yet.", // pending team OK (issue fee design 9)
  cardCodeLabel: "Card email {n} · card ending {last4}", // pending team OK (issue fee design 9)
  cardCodeExpires: "Expires in {time}", // pending team OK (issue fee design 9)
  // rewards
  rewardSaved: "Reward mix saved. It applies from epoch", // pending team OK
  needsLink: "Link your HyperCore address first.", // pending team OK
  historyRoute: "Route", // pending team OK
  historyUnits: "Units", // pending team OK
  historyPrice: "Executed price", // pending team OK
  historyTx: "Transaction", // pending team OK
  claimRewards: "Claim cashback for epoch", // pending team OK (BACKLOG 75)
  claimDone: "Cashback claimed.", // pending team OK (BACKLOG 75)
  // hyperliquid link
  linkSign: "Sign with your wallet", // pending team OK
  linkPendingUntil: "Change takes effect at", // pending team OK
  linkUnlink: "Unlink", // pending team OK
  linkWrongSigner: "Your wallet does not control that address.", // pending team OK
  linkWrongChain: "This request is for another network. Please reload.", // pending team OK
  linkSwitchNetwork: "Switch your wallet to the Hyvra network, then try again.", // pending team OK
  linkNoWallet: "No wallet found in this browser.", // pending team OK
  linkVerified: "Verified", // pending team OK
  // status page
  statusTitle: "Program status", // pending team OK
  statusBin: "Card program", // pending team OK
  statusFloat: "Float balances", // pending team OK
  statusRun: "Last reward run", // pending team OK
  statusNoRun: "No reward run has happened yet.", // pending team OK
  statusPool: "Pool size", // pending team OK
  statusCaps: "Caps in force", // pending team OK
  statusPaymaster: "Gas budget left today", // pending team OK
  statusLeaves: "Leaves file", // pending team OK
  statusPerReload: "Per reload", // pending team OK
  refundNotReady: "Refund is not available yet.", // pending team OK
  statusEpoch: "Epoch", // pending team OK
  statusRunState: "Run status", // pending team OK
  statusEscrow: "Reloads in progress", // pending team OK
  statusRelay: "Card payments in flight (Relay)", // pending team OK (BACKLOG 111)
  statusPerAccountDay: "Per account per day", // pending team OK
  statusGlobalDay: "All accounts per day", // pending team OK
  statusGlobalLeft: "All accounts left today", // pending team OK
  statusLag: "Indexer delay (seconds)", // pending team OK
  statusNeverRan: "Not started yet", // pending team OK
  statusStale: "Last known value", // pending team OK
} as const;

/** Fills the {name} slots of a string from S. A missing value leaves the slot visible (never a silent blank). */
export const fill = (s: string, v: Record<string, string | number>): string =>
  s.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? String(v[k]) : m));
