// The Pay card: one bottom sheet with both ways to add cash.
// - Apple Pay, through Coinbase's headless onramp: as soon as the card opens
//   the server makes a Coinbase order, and its payment page, which is just
//   Coinbase's Apple Pay button, loads in a WebView in the Apple Pay slot.
//   Coinbase requires the person to tap that button themselves; until its page
//   says it's ready, our own button sits on top. USDC lands in the person's
//   wallet (their cash). Coinbase needs a verified email once (we ask for it
//   and a 6-digit code) and a phone checked by SMS in the last 60 days.
// - Card, through Privy's funding sheet (as before).
// Either way we then watch the cash balance, and for Apple Pay the Coinbase
// order too, until the money shows up.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent, type WebViewProps } from 'react-native-webview';
import { useEmbeddedEthereumWallet } from '@privy-io/expo';
import { useFundWallet } from '@privy-io/expo/ui';
import { base } from 'viem/chains';
import { color, radius, spacing, type } from '../theme';
import { Button } from './Button';
import {
  apiErrorCode,
  getApplePayOrder,
  getCash,
  sendApplePayEmail,
  startApplePay,
  verifyApplePayEmail,
} from '../api';
import { copy } from '../copy';
import { usd2 } from '../fees';
import { track } from '../observe';

// react-native-webview's class typings resolve to `never` props with this
// React Native/React version; the component itself is fine.
const CoinbaseWebView = WebView as unknown as React.ComponentType<
  WebViewProps & { ref?: React.Ref<WebView> }
>;

// Coinbase's page talks to iOS apps through window.webkit.messageHandlers.cbOnramp
// (their iOS docs: the name must be exactly "cbOnramp"). react-native-webview
// only registers "ReactNativeWebView", so add a cbOnramp that forwards to it,
// and forward window postMessage events too. Runs before the page's scripts.
const CB_ONRAMP_BRIDGE = `
(function () {
  function send(m) {
    try {
      window.ReactNativeWebView.postMessage(typeof m === 'string' ? m : JSON.stringify(m));
    } catch (e) {}
  }
  try {
    var h = window.webkit && window.webkit.messageHandlers;
    if (h && !h.cbOnramp) {
      try { Object.defineProperty(h, 'cbOnramp', { value: { postMessage: send }, configurable: true }); }
      catch (e) { h.cbOnramp = { postMessage: send }; }
    }
  } catch (e) {}
  window.addEventListener('message', function (e) {
    var d = e && e.data;
    if (d && (typeof d === 'string' ? d.indexOf('onramp_api.') >= 0 : String(d.eventName || '').indexOf('onramp_api.') === 0)) send(d);
  });
})();
true;
`;

/** Coinbase's Apple Pay minimum. */
export const APPLE_PAY_MIN_USD = 5;

/** How much to add to cover `shortUsd`: a little over (Coinbase can take a fee), whole dollars, $5 minimum. */
export function topUpFor(shortUsd: number): number {
  return Math.max(APPLE_PAY_MIN_USD, Math.ceil(shortUsd * 1.03));
}

const TERMS = {
  guest: 'https://www.coinbase.com/legal/guest-checkout/us',
  user: 'https://www.coinbase.com/legal/user_agreement',
  privacy: 'https://www.coinbase.com/legal/privacy',
};

type Step = 'choose' | 'email' | 'code' | 'waiting' | 'slow';
/** The Apple Pay slot: making the order, Coinbase's button ready, needs an email first, or not offered. */
type Apple = 'loading' | 'ready' | 'needs_email' | 'off';

/** What to tell the person for a Coinbase error code, and whether Apple Pay is worth retrying. */
function appleErrorFor(errorCode: string): { message: string; off: boolean } {
  if (/GUEST_TRANSACTION_LIMIT|GUEST_TRANSACTION_COUNT|GUEST_DAILY_TRANSACTION_COUNT/.test(errorCode)) {
    return { message: copy.payLimit, off: true };
  }
  if (/GUEST_REGION/.test(errorCode)) return { message: copy.payUsOnly, off: true };
  if (/APPLE_PAY_NOT_SETUP|APPLE_PAY_NOT_SUPPORTED/.test(errorCode)) {
    return { message: copy.payNoWalletCard, off: true };
  }
  if (/GUEST_CARD_|GUEST_INVALID_CARD/.test(errorCode)) return { message: copy.payDeclined, off: false };
  if (/BUY_FAILED|SEND_FAILED|AVS_VALIDATION_FAILED/.test(errorCode)) {
    return { message: copy.payNotCharged, off: false };
  }
  return { message: copy.payAppleFailed, off: false };
}

type Props = {
  visible: boolean;
  amount: number;
  onClose: () => void;
  /** Cash arrived; `cash` is the new balance. */
  onPaid: (cash: number) => void;
};

const WAIT_MS = 120_000;
const POLL_MS = 3000;
/** Coinbase's page should say it loaded well before this. */
const LOAD_MS = 20_000;
/** Expired links are remade this many times in a row before giving up. */
const MAX_REMAKES = 2;

export function PayCard({ visible, amount, onClose, onPaid }: Props) {
  const insets = useSafeAreaInsets();
  const wallets = useEmbeddedEthereumWallet();
  const { fundWallet } = useFundWallet();
  const [step, setStep] = useState<Step>('choose');
  const [error, setError] = useState<string | null>(null);
  const [apple, setApple] = useState<Apple>('loading');
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [payUrl, setPayUrl] = useState<string | null>(null);
  // Privy's card sheet draws at the app root, under this Modal: step aside while it's open.
  const [privyOpen, setPrivyOpen] = useState(false);
  const orderId = useRef<string | null>(null);
  const paying = useRef(false);
  const remakes = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const cashBefore = useRef<number | null>(null);
  const alive = useRef(false);
  const webRef = useRef<WebView>(null);

  const later = (fn: () => void, ms: number) => {
    timers.current.push(setTimeout(fn, ms));
  };
  const clearTimers = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  };
  useEffect(() => clearTimers, []);

  // ── Apple Pay ──────────────────────────────────────────────────────────
  // Make a Coinbase order and load its button. Each order's link is used once:
  // after a cancel or an error we make a new one.
  const prepareApple = useCallback(async () => {
    clearTimers();
    paying.current = false;
    orderId.current = null;
    setPayUrl(null);
    setApple('loading');
    try {
      const order = await startApplePay(amount);
      if (!alive.current) return;
      orderId.current = order.orderId;
      setPayUrl(order.url);
      // Coinbase's page never said it loaded: don't leave a spinner in the slot.
      later(() => {
        if (!alive.current) return;
        setApple((a) => {
          if (a !== 'loading') return a;
          setPayUrl(null);
          setError(copy.payAppleFailed);
          return 'off';
        });
      }, LOAD_MS);
    } catch (err) {
      if (!alive.current) return;
      const c = apiErrorCode(err);
      if (c === 'need_email' || c === 'need_email_code') {
        setApple('needs_email');
        return;
      }
      setApple('off');
      if (c === 'us_only') setError(copy.payUsOnly);
      else if (c === 'limit') setError(copy.payLimit);
      else if (c === 'need_phone_code') setError(copy.payConfirmPhone);
      else if (c === 'bad_amount') setError(copy.payMin(usd2(APPLE_PAY_MIN_USD)));
      else setError(copy.payAppleFailed);
    }
  }, [amount]);

  // Fresh card each time it opens, with Coinbase's button on its way.
  useEffect(() => {
    alive.current = visible;
    if (!visible) return;
    setStep('choose');
    setError(null);
    setBusy(false);
    setCode('');
    setPrivyOpen(false);
    remakes.current = 0;
    cashBefore.current = null;
    getCash()
      .then((c) => {
        cashBefore.current = c;
      })
      .catch(() => undefined);
    void prepareApple();
    return () => {
      alive.current = false;
      clearTimers();
      setPayUrl(null);
    };
  }, [visible, prepareApple]);

  // Wait for the cash. For Apple Pay, Coinbase's order also says when it's
  // done or failed, sooner than the balance sometimes does.
  const waitForCash = useCallback(
    async (followOrder: string | null) => {
      setStep('waiting');
      const before = cashBefore.current ?? (await getCash().catch(() => 0));
      const started = Date.now();
      while (alive.current && Date.now() - started < WAIT_MS) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        const [now, order] = await Promise.all([
          getCash().catch(() => null),
          followOrder ? getApplePayOrder(followOrder).catch(() => null) : Promise.resolve(null),
        ]);
        if ((now != null && now > before + 0.5) || order?.status === 'completed') {
          track('add_cash_finished', { amount });
          if (alive.current) onPaid(now ?? before + amount);
          return;
        }
        if (order?.status === 'failed') {
          track('apple_pay_failed', { event: 'order_failed' });
          if (!alive.current) return;
          setStep('choose');
          setError(copy.payNotCharged);
          void prepareApple();
          return;
        }
      }
      if (alive.current) setStep('slow');
    },
    [amount, onPaid, prepareApple],
  );

  const sendEmail = async () => {
    setError(null);
    setBusy(true);
    try {
      await sendApplePayEmail(email.trim());
      setStep('code');
    } catch {
      setError(copy.didntGo);
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setError(null);
    setBusy(true);
    try {
      await verifyApplePayEmail(code.trim());
      setStep('choose');
      void prepareApple();
    } catch {
      setError(copy.payCodeWrong);
    } finally {
      setBusy(false);
    }
  };

  /** Apple Pay ended without money moving: say why, and get a fresh button unless it's no use. */
  const endApplePay = (message: string | null, off = false) => {
    paying.current = false;
    setStep('choose');
    setError(message);
    if (off) {
      clearTimers();
      setPayUrl(null);
      setApple('off');
    } else {
      void prepareApple();
    }
  };

  const onMessage = (e: WebViewMessageEvent) => {
    let name = '';
    let errorCode = '';
    try {
      const m = JSON.parse(e.nativeEvent.data);
      name = String(m?.eventName ?? '');
      errorCode = String(m?.data?.errorCode ?? '');
    } catch {
      return;
    }
    switch (name) {
      case 'onramp_api.load_success':
        remakes.current = 0;
        setApple('ready');
        break;
      case 'onramp_api.commit_success':
        // Paid. Keep the page alive: it goes on to report the transfer.
        paying.current = true;
        setError(null);
        track('apple_pay_paid', { amount });
        void waitForCash(orderId.current);
        break;
      case 'onramp_api.polling_success':
        break;
      case 'onramp_api.cancel':
        if (!paying.current) endApplePay(null);
        break;
      case 'onramp_api.load_error':
        // The link expired: make a new order, quietly, a couple of times.
        if (errorCode === 'ERROR_CODE_INIT' && remakes.current < MAX_REMAKES) {
          remakes.current += 1;
          void prepareApple();
          break;
        }
        track('apple_pay_failed', { event: name, errorCode });
        endApplePay(appleErrorFor(errorCode).message, true);
        break;
      case 'onramp_api.commit_error':
      case 'onramp_api.validate_merchant_error':
      case 'onramp_api.polling_error': {
        track('apple_pay_failed', { event: name, errorCode });
        const { message, off } = appleErrorFor(errorCode);
        endApplePay(message, off);
        break;
      }
      default:
        break;
    }
  };

  // ── Card (Privy) ───────────────────────────────────────────────────────
  // Card: hide this sheet, and only once iOS reports it gone (onDismiss) open
  // Privy's sheet; iOS won't present one sheet while another is closing.
  const cardPending = useRef(false);
  const card = () => {
    if (!wallets.wallets[0]?.address) return;
    setError(null);
    track('add_cash_started', { amount, method: 'card' });
    cardPending.current = true;
    setPrivyOpen(true);
  };

  const runCard = async () => {
    const address = wallets.wallets[0]?.address;
    if (!address) return;
    try {
      await fundWallet({
        address,
        chain: base,
        asset: 'USDC',
        amount: amount.toFixed(2),
      });
      setPrivyOpen(false);
      void waitForCash(null);
    } catch {
      // Privy rejects when the person closes its sheet: come back here, with
      // a fresh Apple Pay button (the old page went with the hidden sheet).
      setPrivyOpen(false);
      if (apple !== 'off' && apple !== 'needs_email') void prepareApple();
    }
  };

  const closable = step !== 'waiting';
  const amountLabel = usd2(amount);
  const showApple = step === 'choose' && apple !== 'off';
  const open = (url: string) => () => void Linking.openURL(url);

  return (
    <Modal
      visible={visible && !privyOpen}
      transparent
      animationType="slide"
      onDismiss={() => {
        if (!cardPending.current) return;
        cardPending.current = false;
        void runCard();
      }}
      onRequestClose={() => {
        if (closable) onClose();
      }}>
      <Pressable
        style={styles.backdrop}
        onPress={() => {
          if (closable) onClose();
        }}
      />
      <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}>
        <Text style={styles.title}>{copy.payTitle(amountLabel)}</Text>

        {step === 'choose' && (
          <>
            <Text style={styles.sub}>{copy.paySub(amountLabel)}</Text>
            {error ? <Text style={styles.error}>{error}</Text> : null}
          </>
        )}

        {step === 'email' && (
          <>
            <Text style={styles.sub}>{copy.payEmailBody}</Text>
            <TextInput
              style={styles.input}
              value={email}
              onChangeText={setEmail}
              placeholder={copy.payEmailPlaceholder}
              placeholderTextColor={color.textSecondary}
              autoCapitalize="none"
              autoComplete="email"
              keyboardType="email-address"
              textContentType="emailAddress"
              autoFocus
            />
            {error ? <Text style={styles.error}>{error}</Text> : null}
            <Button disabled={!/\S+@\S+\.\S+/.test(email)} loading={busy} onPress={() => void sendEmail()}>
              {copy.payEmailButton}
            </Button>
          </>
        )}

        {step === 'code' && (
          <>
            <Text style={styles.sub}>{copy.payCodeBody(email.trim())}</Text>
            <TextInput
              style={styles.input}
              value={code}
              onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456"
              placeholderTextColor={color.textSecondary}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
              autoFocus
            />
            {error ? <Text style={styles.error}>{error}</Text> : null}
            <Button disabled={code.length !== 6} loading={busy} onPress={() => void verify()}>
              {copy.payCodeButton}
            </Button>
          </>
        )}

        {step === 'waiting' && (
          <View style={styles.center}>
            <ActivityIndicator color={color.ink} />
            <Text style={styles.sub}>{copy.payWaiting(amountLabel)}</Text>
            <Text style={styles.terms}>{copy.payWaitingNote}</Text>
          </View>
        )}

        {step === 'slow' && (
          <>
            <Text style={styles.sub}>{copy.payStillComing}</Text>
            <Button onPress={onClose}>{copy.done}</Button>
          </>
        )}

        {/* The Apple Pay slot. Coinbase's page stays mounted here, in the same
            place in the tree, from load until the money lands. */}
        {payUrl ? (
          <View
            style={showApple ? styles.appleSlot : styles.hidden}
            pointerEvents={showApple && apple === 'ready' ? 'auto' : 'none'}
          >
            <CoinbaseWebView
              ref={webRef}
              style={{ flex: 1, backgroundColor: 'transparent' }}
              source={{ uri: payUrl }}
              onMessage={onMessage}
              injectedJavaScriptBeforeContentLoaded={CB_ONRAMP_BRIDGE}
              javaScriptEnabled
              domStorageEnabled
              sharedCookiesEnabled
              thirdPartyCookiesEnabled
              allowsInlineMediaPlayback
              originWhitelist={['*']}
              setSupportMultipleWindows={false}
              javaScriptCanOpenWindowsAutomatically
              scrollEnabled={false}
            />
            {showApple && apple !== 'ready' ? (
              <View style={styles.appleCover} pointerEvents="none">
                <Button variant="ink" loading>
                  {copy.applePay}
                </Button>
              </View>
            ) : null}
          </View>
        ) : showApple ? (
          <Button
            variant="ink"
            loading={apple === 'loading'}
            onPress={() => {
              setError(null);
              setStep('email');
            }}
          >
            {copy.applePay}
          </Button>
        ) : null}

        {step === 'choose' && (
          <>
            <Button variant="secondary" disabled={busy} onPress={card}>
              {copy.payWithCard}
            </Button>
            {apple !== 'off' && (
              <Text style={styles.terms}>
                {copy.payTermsLead}
                <Text style={styles.link} onPress={open(TERMS.guest)}>
                  {copy.payTermsGuest}
                </Text>
                {', '}
                <Text style={styles.link} onPress={open(TERMS.user)}>
                  {copy.payTermsUser}
                </Text>
                {' and '}
                <Text style={styles.link} onPress={open(TERMS.privacy)}>
                  {copy.payTermsPrivacy}
                </Text>
                {'.'}
              </Text>
            )}
          </>
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(10,11,13,0.32)' },
  sheet: {
    backgroundColor: color.canvas,
    borderTopLeftRadius: radius.tile,
    borderTopRightRadius: radius.tile,
    paddingHorizontal: spacing.screenPad,
    paddingTop: 24,
    gap: 12,
  },
  title: { ...type.titleSm, color: color.ink },
  sub: { ...type.bodyRegular, color: color.textSecondary },
  actions: { gap: 10, marginTop: 4 },
  terms: { ...type.caption, color: color.textSecondary, textAlign: 'center' },
  error: { ...type.caption, color: color.moveDownInk },
  center: { alignItems: 'center', gap: 10, paddingVertical: 24 },
  input: {
    ...type.body,
    color: color.ink,
    backgroundColor: color.card,
    borderRadius: radius.card,
    paddingHorizontal: 16,
    height: 56,
  },
  link: { textDecorationLine: 'underline' },
  // Coinbase's page is the Apple Pay button: the person taps it themselves.
  appleSlot: { height: 64, borderRadius: radius.pill, overflow: 'hidden' },
  // Our button over Coinbase's until its page says it's ready.
  appleCover: { ...StyleSheet.absoluteFill, justifyContent: 'center', backgroundColor: color.canvas },
  // Kept alive (Coinbase keeps reporting while the money moves) but out of sight.
  hidden: { ...StyleSheet.absoluteFill, opacity: 0, zIndex: -1 },
});
