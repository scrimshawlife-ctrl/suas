import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { useSingleFlight } from '../../lib/single-flight';
import { useBlocks, useUnblock } from './api';

const blockedOn = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium',
  timeZone: 'America/Los_Angeles',
});

/** Settings: "People you blocked", with Unblock (R22.12 (d), (e)). Names only, no other data. */
export function BlockedPeopleSection() {
  const blocks = useBlocks();
  const unblock = useUnblock();
  const flight = useSingleFlight();

  return (
    <Card aria-labelledby="blocked" padding="none" className="flex flex-col gap-4 p-10 max-sm:p-6">
      <h2 id="blocked" className="heading text-32">
        People you blocked
      </h2>
      {blocks.isPending ? <p className="text-slate">Loading…</p> : null}
      {blocks.isError ? (
        <div className="flex flex-col items-start gap-3">
          <p>{"We couldn't load this list."}</p>
          <Button variant="secondary" size="small" onClick={() => void blocks.refetch()}>
            Try again
          </Button>
        </div>
      ) : null}
      {blocks.data?.length === 0 ? <p>{"You haven't blocked anyone."}</p> : null}
      {blocks.data && blocks.data.length > 0 ? (
        <ul className="flex flex-col divide-y divide-line">
          {blocks.data.map((block) => {
            const shown = block.display_name?.trim();
            const name = shown || 'Name not shown';
            const busy = unblock.isPending && unblock.variables === block.block_id;
            return (
              <li
                key={block.block_id}
                className="flex flex-wrap items-center justify-between gap-3 py-3"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="font-bold break-words">{name}</span>
                  <span className="text-16 text-slate">
                    Blocked {blockedOn.format(new Date(block.created_at))}
                  </span>
                </div>
                <Button
                  variant="secondary"
                  size="small"
                  aria-label={shown ? `Unblock ${shown}` : 'Unblock this person'}
                  disabled={unblock.isPending}
                  onClick={() => flight(() => unblock.mutateAsync(block.block_id))}
                >
                  {busy ? 'Unblocking…' : 'Unblock'}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {unblock.isError ? (
        <p role="alert" className="font-bold">
          {"We couldn't unblock this person. Try again."}
        </p>
      ) : null}
    </Card>
  );
}
