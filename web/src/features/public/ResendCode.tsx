import { useEffect, useId, useState } from 'react';
import { useStartChallenge } from '../../api/auth';
import { isApiError } from '../../api/errors';
import { Button } from '../../components/Button';
import { useSingleFlight } from '../../lib/single-flight';
import { signInErrorMessage, waitPhrase } from './signin-flow';

/** Client pause between sends. The server's own limit (3 per address per 15 minutes) still holds. */
export const RESEND_COOLDOWN_SECONDS = 30;

/**
 * "Send a new code" on the code screen, through the same challenge call as Sign in. The screen
 * opens right after a send, so it starts waiting. Every answer reads the same for any address,
 * as the challenge itself does (AUTH.md §9.5), so it never tells whether an account exists.
 */
export function ResendCode({ email }: { email: string }) {
  const start = useStartChallenge();
  const flight = useSingleFlight();
  const helperId = useId();
  const [until, setUntil] = useState(() => Date.now() + RESEND_COOLDOWN_SECONDS * 1000);
  const [now, setNow] = useState(() => Date.now());
  const [sent, setSent] = useState(false);
  const remaining = Math.max(0, Math.ceil((until - now) / 1000));
  const waiting = remaining > 0;

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  const waitFor = (seconds: number) => {
    const at = Date.now();
    setNow(at);
    setUntil(at + seconds * 1000);
  };

  const resend = () => {
    flight(async () => {
      setSent(false);
      try {
        await start.mutateAsync({ destination: email });
      } catch (error) {
        // A 429 says how long to wait; hold the button for that long too.
        if (isApiError(error) && error.retryAfterSeconds !== null) {
          waitFor(error.retryAfterSeconds);
        }
        return; // shown from `start.error`
      }
      setSent(true);
      waitFor(RESEND_COOLDOWN_SECONDS);
    });
  };

  return (
    <div className="flex flex-col items-start gap-1.5">
      <Button
        variant="secondary"
        size="small"
        disabled={waiting || start.isPending}
        aria-describedby={waiting ? helperId : undefined}
        onClick={resend}
      >
        {start.isPending ? 'Sending a new code' : 'Send a new code'}
      </Button>
      {waiting ? (
        <p id={helperId} className="text-16 text-slate">
          You can send a new code in {waitPhrase(remaining)}.
        </p>
      ) : null}
      <p role="status" className="text-16 empty:hidden">
        {sent ? 'If this email is enrolled, a new code was sent.' : null}
      </p>
      {start.isError ? (
        <p role="alert" className="text-16 font-bold">
          {signInErrorMessage(start.error)}
        </p>
      ) : null}
    </div>
  );
}
