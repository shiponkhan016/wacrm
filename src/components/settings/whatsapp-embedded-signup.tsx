'use client';

/**
 * Scanlyra one-click WhatsApp connect (Meta Embedded Signup).
 *
 * The client only logs in with Facebook in Meta's popup and picks
 * their business / WhatsApp account / number. No Phone Number ID,
 * WABA ID, token or PIN is ever shown to or typed by the client —
 * the server completes the connection (see
 * /api/whatsapp/embedded-signup).
 *
 * Requires (build-time, public — IDs are not secrets):
 *   NEXT_PUBLIC_META_APP_ID
 *   NEXT_PUBLIC_WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID
 * Until both are set the card renders an honest "setup pending"
 * state and the manual form below remains the fallback.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  BadgeCheck,
  Loader2,
  MessageCircle,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  embeddedSignupLoginOptions,
  isMetaMessageOrigin,
  parseEmbeddedSignupMessage,
  type EmbeddedSignupSession,
} from '@/lib/whatsapp/embedded-signup';

const APP_ID = process.env.NEXT_PUBLIC_META_APP_ID?.trim();
const CONFIG_ID =
  process.env.NEXT_PUBLIC_WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID?.trim();

type Phase =
  | 'idle'
  | 'loading-sdk'
  | 'popup'
  | 'connecting'
  | 'done'
  | 'error';

interface FbLoginResponse {
  status?: string;
  authResponse?: { code?: string } | null;
}
interface FbSdk {
  init: (opts: Record<string, unknown>) => void;
  login: (
    cb: (response: FbLoginResponse) => void,
    opts: Record<string, unknown>,
  ) => void;
}
declare global {
  interface Window {
    FB?: FbSdk;
    fbAsyncInit?: () => void;
  }
}

let sdkPromise: Promise<FbSdk> | null = null;
function loadFacebookSdk(appId: string): Promise<FbSdk> {
  if (window.FB) return Promise.resolve(window.FB);
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<FbSdk>((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB?.init({
        appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: 'v21.0',
      });
      if (window.FB) resolve(window.FB);
      else reject(new Error('Facebook SDK failed to initialise'));
    };
    const script = document.createElement('script');
    script.src = 'https://connect.facebook.net/en_US/sdk.js';
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      sdkPromise = null;
      reject(new Error('Facebook SDK failed to load'));
    };
    document.body.appendChild(script);
  });
  return sdkPromise;
}

export function WhatsAppEmbeddedSignup({
  disabled,
  onConnected,
}: {
  disabled?: boolean;
  onConnected?: () => void;
}) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [message, setMessage] = useState<string>('');
  const codeRef = useRef<string | null>(null);
  const sessionRef = useRef<EmbeddedSignupSession | null>(null);
  const submittedRef = useRef(false);

  const configured = Boolean(APP_ID && CONFIG_ID);
  const busy =
    phase === 'loading-sdk' || phase === 'popup' || phase === 'connecting';

  const submit = useCallback(async () => {
    const code = codeRef.current;
    const session = sessionRef.current;
    if (!code || !session || submittedRef.current) return;
    submittedRef.current = true;
    setPhase('connecting');
    setMessage('Finishing your connection securely…');
    try {
      const res = await fetch('/api/whatsapp/embedded-signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          waba_id: session.wabaId,
          phone_number_id: session.phoneNumberId,
          business_id: session.businessId,
          event: session.event,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || payload.success === false) {
        throw new Error(
          payload.error || 'Connection could not be completed.',
        );
      }
      const number = payload.phone_info?.display_phone_number;
      setPhase('done');
      setMessage(
        number
          ? `${number} is connected. Customer messages will appear in your inbox.`
          : 'Your WhatsApp number is connected.',
      );
      toast.success('WhatsApp connected');
      onConnected?.();
    } catch (err) {
      submittedRef.current = false;
      codeRef.current = null;
      sessionRef.current = null;
      setPhase('error');
      setMessage(
        err instanceof Error
          ? err.message
          : 'Connection could not be completed. Please try again.',
      );
    }
  }, [onConnected]);

  // Session info (asset IDs) arrives via postMessage, independently
  // of the FB.login callback that carries the code.
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (!isMetaMessageOrigin(event.origin)) return;
      const parsed = parseEmbeddedSignupMessage(event.data);
      if (parsed.kind === 'finish') {
        sessionRef.current = parsed.session;
        void submit();
      } else if (parsed.kind === 'cancel') {
        setPhase('idle');
        setMessage('Connection cancelled — nothing was changed.');
      } else if (parsed.kind === 'error') {
        setPhase('error');
        setMessage(
          'Meta reported a problem during signup. Please try again.',
        );
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [submit]);

  async function handleConnect() {
    if (!configured || busy || disabled) return;
    codeRef.current = null;
    sessionRef.current = null;
    submittedRef.current = false;
    setMessage('');
    try {
      setPhase('loading-sdk');
      const fb = await loadFacebookSdk(APP_ID!);
      setPhase('popup');
      fb.login(
        (response) => {
          const code = response.authResponse?.code;
          if (!code) {
            setPhase('idle');
            setMessage(
              'Facebook login was closed before finishing — nothing was changed.',
            );
            return;
          }
          codeRef.current = code;
          // Session info may already have arrived; if not, the
          // message listener submits as soon as it does. The code
          // is short-lived, so submit immediately when possible.
          if (sessionRef.current) void submit();
          else {
            setPhase('connecting');
            setMessage('Almost there — confirming your number with Meta…');
          }
        },
        embeddedSignupLoginOptions(CONFIG_ID!) as unknown as Record<
          string,
          unknown
        >,
      );
    } catch (err) {
      setPhase('error');
      setMessage(
        err instanceof Error
          ? err.message
          : 'Could not open Facebook login. Please try again.',
      );
    }
  }

  return (
    <div className="relative overflow-hidden rounded-2xl border border-amber-300/20 bg-gradient-to-br from-[#0a1633] via-[#0d1f4b] to-[#132a63] p-6 text-white shadow-[0_20px_50px_-20px_rgba(10,22,51,0.8)] sm:p-8">
      <div
        aria-hidden
        className="pointer-events-none absolute -right-16 -top-16 size-56 rounded-full bg-amber-400/15 blur-3xl"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute -bottom-20 -left-10 size-48 rounded-full bg-emerald-400/10 blur-3xl"
      />
      <div className="relative">
        <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-amber-300">
          <Sparkles className="size-3.5" />
          Scanlyra · Recommended
        </div>
        <h3 className="mt-3 text-xl font-semibold leading-snug sm:text-2xl">
          Connect WhatsApp in one click
        </h3>
        <p className="mt-2 max-w-xl text-sm leading-relaxed text-slate-300">
          Log in with Facebook, choose your business and number, and
          you are done. No IDs, no tokens, no technical setup — we
          handle everything securely behind the scenes.
        </p>

        <ol className="mt-5 grid gap-3 text-sm text-slate-200 sm:grid-cols-3">
          {[
            'Log in with Facebook',
            'Pick your WhatsApp number',
            'Start receiving messages',
          ].map((step, i) => (
            <li
              key={step}
              className="flex items-center gap-2.5 rounded-xl bg-white/5 px-3.5 py-3 ring-1 ring-white/10"
            >
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-amber-400/90 text-xs font-bold text-[#0a1633]">
                {i + 1}
              </span>
              {step}
            </li>
          ))}
        </ol>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Button
            type="button"
            onClick={handleConnect}
            disabled={!configured || busy || disabled}
            className="h-11 rounded-xl bg-[#1877f2] px-5 text-sm font-semibold text-white shadow-lg shadow-blue-950/40 transition hover:bg-[#1667d9] disabled:opacity-60"
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" />
            ) : phase === 'done' ? (
              <BadgeCheck className="size-4" />
            ) : (
              <MessageCircle className="size-4" />
            )}
            {phase === 'connecting'
              ? 'Connecting…'
              : phase === 'done'
                ? 'Connected'
                : 'Connect with Facebook'}
          </Button>
          <span className="inline-flex items-center gap-1.5 text-xs text-slate-300">
            <ShieldCheck className="size-3.5 text-emerald-300" />
            Your number stays yours. Disconnect anytime.
          </span>
        </div>

        {!configured && (
          <p className="mt-4 rounded-xl bg-amber-400/10 px-4 py-3 text-sm text-amber-200 ring-1 ring-amber-300/20">
            One-click connect is being switched on for this workspace.
            Until then, use the manual connection below or contact
            Scanlyra support — we will connect it for you.
          </p>
        )}
        {message && (
          <p
            role="status"
            className={`mt-4 rounded-xl px-4 py-3 text-sm ring-1 ${
              phase === 'error'
                ? 'bg-red-500/10 text-red-200 ring-red-400/25'
                : phase === 'done'
                  ? 'bg-emerald-400/10 text-emerald-200 ring-emerald-300/25'
                  : 'bg-white/5 text-slate-200 ring-white/10'
            }`}
          >
            {message}
          </p>
        )}
      </div>
    </div>
  );
}
