import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { GATE_CODES, hasApiCode } from '../../api/errors';
import { useDeleteAccount } from '../../api/me';
import { paths } from '../../app/paths';
import { expireLocalSession } from '../../app/session';
import { BackLink } from '../../components/BackLink';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Page } from '../../components/Page';
import type { LandingState } from '../public/LandingPage';
import { errorSentence } from './errors';

/** /settings/delete-account: says what deletion does, asks once more, then deletes (R21.4). */
export default function DeleteAccountPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // The hook forgets the session after this; the landing notice says how it ended. flushSync
  // renders the landing before the token drops, or the sign-in guard redirects first and the
  // notice is lost (the landing route is eager for the same reason, router.tsx).
  const remove = useDeleteAccount(async (outcome) => {
    const state: LandingState = { sessionEnded: outcome };
    await navigate(paths.landing, { replace: true, state, flushSync: true });
  });
  const [confirming, setConfirming] = useState(false);

  // The sign-in is too old to delete with. Sign-in brings the person back here; no session-ended
  // notice, since the account is untouched and only this tab's session is dropped.
  const signInAgain = () => {
    expireLocalSession(queryClient);
    void navigate(paths.signIn, { replace: true, state: { from: paths.deleteAccount } });
  };
  const action = hasApiCode(remove.error, GATE_CODES.reauthenticationRequired)
    ? {
        label: 'Sign in again',
        error: 'For your security, sign in again to delete your account.',
        onConfirm: signInAgain,
      }
    : {
        label: 'Delete account',
        error: remove.isError ? errorSentence(remove.error, 'delete your account') : undefined,
        onConfirm: () => remove.mutate(),
      };

  return (
    <Page width="narrow">
      <BackLink to={paths.settings}>Back to settings</BackLink>
      <h1 className="heading text-40 max-sm:text-30">Delete account</h1>
      <Card padding="none" className="flex flex-col gap-4 p-10 max-sm:p-6">
        <p>When you delete your account, SUAS:</p>
        <ul className="flex list-disc flex-col gap-2 pl-6">
          <li>ends all your sessions, on every device, and closes the account;</li>
          <li>blanks your email address, phone number and display name;</li>
          <li>
            removes your sign-in codes, your notification addresses and your trusted-contact
            invitations;
          </li>
          <li>
            releases any Veteran-confirmation details, so they can be used on another account.
          </li>
        </ul>
        <p>
          Requests and chat messages you sent are not erased. They stay linked to the closed account
          without your name or email address, and a chat stays visible to the other person in it.
          Records of important actions are kept, with IDs only.
        </p>
        <p>
          You cannot undo this. The <Link to={paths.privacy}>Privacy Notice</Link> has the details.
        </p>
        <div className="flex">
          <Button size="form" onClick={() => setConfirming(true)}>
            Delete my account
          </Button>
        </div>
      </Card>
      <ConfirmDialog
        open={confirming}
        title="Delete your account?"
        confirmLabel={action.label}
        cancelLabel="Keep my account"
        pending={remove.isPending}
        error={action.error}
        onConfirm={action.onConfirm}
        onClose={() => {
          setConfirming(false);
          remove.reset();
        }}
      >
        <p>You will be signed out everywhere. This cannot be undone.</p>
      </ConfirmDialog>
    </Page>
  );
}
