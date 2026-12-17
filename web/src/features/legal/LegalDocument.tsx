import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { paths } from '../../app/paths';
import { Page } from '../../components/Page';
import { CONTACT_EMAIL, LAST_UPDATED } from './legal-identity';

/**
 * Shared frame for the /privacy and /terms drafts (R21.8, SUAS-specs 0.14.0). The source
 * drafts' counsel notes are left out; the page carries the draft marker R21.8 names.
 */
export function LegalDocument({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Page width="narrow" className="gap-6">
      <div className="flex flex-col gap-3">
        <h1 className="heading text-40 max-sm:text-30">{title}</h1>
        <p className="font-bold text-slate">
          Draft pending counsel review (D-013). Not legal advice.
        </p>
        <p className="text-slate">Last updated: {LAST_UPDATED}</p>
      </div>
      {children}
    </Page>
  );
}

export function LegalSection({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="heading text-24">{heading}</h2>
      {children}
    </section>
  );
}

export function LegalList({ children }: { children: ReactNode }) {
  return <ul className="flex list-disc flex-col gap-2 pl-6">{children}</ul>;
}

/**
 * The sentence that names the operator's address, given the address as a mailto link, or
 * `fallback` while none is set, so a page never promises a channel that does not exist.
 */
export function ContactOr({
  email = CONTACT_EMAIL,
  fallback,
  children,
}: {
  email?: string;
  fallback: ReactNode;
  children: (link: ReactNode) => ReactNode;
}) {
  if (email === '') return <>{fallback}</>;
  return <>{children(<a href={`mailto:${email}`}>{email}</a>)}</>;
}

/** The self-serve deletion path, "Settings → Delete account", linked to the page. */
export function DeleteAccountPath() {
  return (
    <strong>
      Settings → <Link to={paths.deleteAccount}>Delete account</Link>
    </strong>
  );
}

/** SAFETY_COPY.md §2.1 compact banner and the §0 Veterans Crisis Line note, verbatim. */
export function LegalCrisisNotice() {
  return (
    <>
      <p>
        <strong>
          Immediate danger? <a href="tel:911">Call 911</a>.
        </strong>
        <br />
        For suicide or emotional crisis support, call or text{' '}
        <strong>
          <a href="tel:988">988</a>
        </strong>
        .
        <br />
        <strong>
          Veterans Crisis Line:{' '}
          <a href="sms:838255" aria-label="Veterans Crisis Line: Text 838255">
            Text 838255
          </a>
          .
        </strong>
        <br />
        SUAS provides practical support coordination and is not an emergency-response service.
      </p>
      <p>You can also reach the Veterans Crisis Line by calling or texting 988 and pressing 1.</p>
    </>
  );
}
