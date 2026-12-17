import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useDeleteAccount } from '../../api/me';
import { paths } from '../../app/paths';
import { clearLocalSession } from '../../app/useSignOut';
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
  const remove = useDeleteAccount();
  const [confirming, setConfirming] = useState(false);

  const confirm = () => {
    remove.mutate(undefined, {
      onSuccess: async (outcome) => {
        // The session has ended either way. Leave the signed-in screens first, so the guards do
        // not redirect on the dropped token, then forget the whole session in this tab.
        const state: LandingState = { sessionEnded: outcome };
        await navigate(paths.landing, { replace: true, state });
        clearLocalSession(queryClient);
      },
    });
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
        confirmLabel="Delete account"
        cancelLabel="Keep my account"
        pending={remove.isPending}
        error={remove.isError ? errorSentence(remove.error, 'delete your account') : undefined}
        onConfirm={confirm}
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
