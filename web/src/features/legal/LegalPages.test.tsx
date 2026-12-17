import { render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';
import PrivacyPage from './PrivacyPage';
import TermsPage from './TermsPage';

function renderPage(page: ReactElement) {
  render(<RouterProvider router={createMemoryRouter([{ path: '/', element: page }])} />);
}

const sectionHeadings = () =>
  screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);

/** The crisis numbers inside the page body (SAFETY_COPY.md §2.1), not only the global strip. */
function expectCrisisLinks(section: HTMLElement) {
  expect(within(section).getByRole('link', { name: 'Call 911' })).toHaveAttribute(
    'href',
    'tel:911',
  );
  expect(within(section).getByRole('link', { name: '988' })).toHaveAttribute('href', 'tel:988');
  expect(
    within(section).getByRole('link', { name: 'Veterans Crisis Line: Text 838255' }),
  ).toHaveAttribute('href', 'sms:838255');
}

const sectionOf = (name: string) =>
  screen.getByRole('heading', { level: 2, name }).closest('section') as HTMLElement;

// R21.8 (SUAS-specs 0.14.0): the draft notice and terms carry their substance, not just headings.
describe('Privacy Notice', () => {
  it('shows every section of the draft, in order, with its date', () => {
    renderPage(<PrivacyPage />);
    expect(screen.getByText('Last updated: December 15, 2026')).toBeInTheDocument();
    expect(sectionHeadings()).toEqual([
      'Who we are',
      'Not an emergency service',
      'What we collect',
      'How we use it',
      'AI assistance',
      'Who can see what',
      'Service providers',
      'How long we keep it',
      'Deleting your account',
      'Security',
      'Veteran confirmation with VA',
      'Age and location',
      'HIPAA',
      'Changes to this notice',
      'Contact',
    ]);
  });

  it('states the key facts a person relies on', () => {
    renderPage(<PrivacyPage />);
    expect(sectionOf('Who we are')).toHaveTextContent('SUAS is run by SUAS.');
    expectCrisisLinks(sectionOf('Not an emergency service'));
    const ai = sectionOf('AI assistance');
    expect(ai).toHaveTextContent('Both are optional, and a person always decides what is sent.');
    expect(ai).toHaveTextContent('Nothing is sent automatically.');
    const deleting = sectionOf('Deleting your account');
    expect(deleting).toHaveTextContent('ends all your sessions and closes the account;');
    expect(deleting).toHaveTextContent('Requests and chat messages you sent are not erased');
    expect(sectionOf('HIPAA')).toHaveTextContent(
      'SUAS does not claim to be a HIPAA-covered service',
    );
  });
});

describe('Terms of Use', () => {
  it('shows every section of the draft, in order, with its date', () => {
    renderPage(<TermsPage />);
    expect(screen.getByText('Last updated: December 15, 2026')).toBeInTheDocument();
    expect(sectionHeadings()).toEqual([
      '1. SUAS is not an emergency service',
      '2. Early access',
      '3. Who can use SUAS',
      '4. Your account',
      '5. Veteran status',
      '6. Helpers are peers, not professionals',
      '7. Acceptable use',
      '8. AI suggestions',
      '9. Your content',
      '10. Suspension and closing accounts',
      '11. Deleting your account',
      '12. Disclaimers',
      '13. Limitation of liability',
      '14. Changes to these terms',
      '15. Contact',
    ]);
  });

  it('states the key terms a person agrees to', () => {
    renderPage(<TermsPage />);
    expect(screen.getByRole('link', { name: 'Privacy Notice' })).toHaveAttribute(
      'href',
      '/privacy',
    );
    const emergency = sectionOf('1. SUAS is not an emergency service');
    expectCrisisLinks(emergency);
    expect(emergency).toHaveTextContent('SUAS does not call 911 or any emergency service for you.');
    expect(sectionOf('3. Who can use SUAS')).toHaveTextContent(
      'You must be 18 or older and in the United States.',
    );
    expect(sectionOf('8. AI suggestions')).toHaveTextContent(
      'text with crisis phrases is not sent to it.',
    );
    expect(sectionOf('11. Deleting your account')).toHaveTextContent(
      'You can delete your account at any time in the app under Settings → Delete account',
    );
  });
});
