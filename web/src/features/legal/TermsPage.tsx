import { Link } from 'react-router';
import { paths } from '../../app/paths';
import {
  ContactOr,
  DeleteAccountPath,
  LegalCrisisNotice,
  LegalDocument,
  LegalList,
  LegalSection,
} from './LegalDocument';
import { OPERATOR_NAME } from './legal-identity';

/**
 * /terms: the contributor's draft terms of use (R21.8, SUAS-specs 0.14.0), public. The
 * draft's governing-law section and liability cap hold only counsel notes, so they are left out.
 */
export default function TermsPage() {
  return (
    <LegalDocument title="Terms of Use">
      <p>
        These terms are an agreement between you and {OPERATOR_NAME} (&ldquo;SUAS&rdquo;,
        &ldquo;we&rdquo;). By creating an account or using SUAS, you agree to them. Our{' '}
        <Link to={paths.privacy}>Privacy Notice</Link> explains how we handle your data.
      </p>

      <LegalSection heading="1. SUAS is not an emergency service">
        <LegalCrisisNotice />
        <p>
          SUAS does not call 911 or any emergency service for you. Nobody watches requests,
          check-ins or chats around the clock.
        </p>
      </LegalSection>

      <LegalSection heading="2. Early access">
        <p>
          SUAS is in early access. It is provided &ldquo;as is&rdquo; and &ldquo;as
          available&rdquo;. Features may change, break or stop, and we may end early access or the
          service at any time.
        </p>
      </LegalSection>

      <LegalSection heading="3. Who can use SUAS">
        <p>
          You must be 18 or older and in the United States. Today SUAS serves a set list of
          California counties. You need your own email address.
        </p>
      </LegalSection>

      <LegalSection heading="4. Your account">
        <p>
          You sign in with a one-time code we email to you. Keep access to your email account
          secure: anyone who can read your email can sign in as you. Do not share a code.{' '}
          <ContactOr
            fallback={
              <>
                If you think someone else has used your account, delete the account from{' '}
                <DeleteAccountPath />; that signs out every session, theirs too. A contact address
                will be published on this page.
              </>
            }
          >
            {(link) => <>Tell us at {link} if you think someone else has used your account.</>}
          </ContactOr>{' '}
          You are responsible for what happens under your account.
        </p>
      </LegalSection>

      <LegalSection heading="5. Veteran status">
        <p>
          To ask for help, you tell us that you served. You must tell the truth. Claiming to be a
          Veteran when you are not is not allowed, and we may close the account.
        </p>
      </LegalSection>

      <LegalSection heading="6. Helpers are peers, not professionals">
        <LegalList>
          <li>Helpers are other SUAS users who volunteer their time. They are not SUAS staff.</li>
          <li>
            Helpers are not clinicians, counselors, lawyers or emergency responders, and they do not
            give professional advice.
          </li>
          <li>SUAS does not screen, vet or background-check helpers.</li>
          <li>
            Before a helper sees your name, meeting place or destination, you approve them. You may
            decline a helper.
          </li>
          <li>Use your own judgment, especially before meeting someone in person.</li>
          <li>
            SUAS does not promise that anyone will respond to a request, how quickly, or what the
            outcome will be.
          </li>
        </LegalList>
      </LegalSection>

      <LegalSection heading="7. Acceptable use">
        <p>Do not:</p>
        <LegalList>
          <li>harass, threaten, bully or abuse anyone;</li>
          <li>pretend to be someone else, or misrepresent who you are;</li>
          <li>post or send anything illegal;</li>
          <li>share someone else&rsquo;s personal information without their consent;</li>
          <li>
            create accounts in bulk, automate sign-ups or requests, or try to get around limits;
          </li>
          <li>try to break, probe or overload SUAS, or reach data that is not yours.</li>
        </LegalList>
      </LegalSection>

      <LegalSection heading="8. AI suggestions">
        <p>
          SUAS may use an AI model to suggest how to fill in a request, or to suggest a reply or a
          summary to a helper in a chat. Suggestions can be wrong, incomplete or out of date. A
          person always decides: a Veteran decides what to submit, and a helper decides what to
          send. Do not rely on a suggestion as advice. The model does not handle crises; text with
          crisis phrases is not sent to it. See the Privacy Notice for how this text is processed.
        </p>
      </LegalSection>

      <LegalSection heading="9. Your content">
        <p>
          You keep ownership of what you write. You let SUAS store, display and process it to run
          the service, as the Privacy Notice describes. You are responsible for what you send.
        </p>
      </LegalSection>

      <LegalSection heading="10. Suspension and closing accounts">
        <p>
          We may suspend or close an account, or remove content, if we believe it breaks these
          terms, puts someone at risk, or harms the service. Where it is safe and practical, we will
          tell you why.
        </p>
      </LegalSection>

      <LegalSection heading="11. Deleting your account">
        <p>
          You can delete your account at any time in the app under <DeleteAccountPath />
          <ContactOr fallback={null}>{(link) => <>, or by writing to {link}</>}</ContactOr>. The
          Privacy Notice explains what is removed and what is kept.
        </p>
      </LegalSection>

      <LegalSection heading="12. Disclaimers">
        <p>To the extent the law allows:</p>
        <LegalList>
          <li>
            SUAS is provided without warranties of any kind, express or implied, including fitness
            for a particular purpose and uninterrupted or error-free service.
          </li>
          <li>
            We are not responsible for what users, helpers or other people say or do, on or off
            SUAS.
          </li>
          <li>
            We do not guarantee that help will be found or that any resource listed is current.
          </li>
        </LegalList>
      </LegalSection>

      <LegalSection heading="13. Limitation of liability">
        <p>
          To the extent the law allows, {OPERATOR_NAME} is not liable for indirect, incidental,
          special or consequential damages, or for harm caused by other users.
        </p>
      </LegalSection>

      <LegalSection heading="14. Changes to these terms">
        <p>
          We may change these terms. We will post the new version here and update the date at the
          top. If a change is significant, we will tell you by email or in the app before it takes
          effect. If you keep using SUAS after that, you accept the new terms.
        </p>
      </LegalSection>

      <LegalSection heading="15. Contact">
        <p>
          <ContactOr fallback="A contact address for questions about these terms will be published on this page.">
            {(link) => <>Questions about these terms: {link}.</>}
          </ContactOr>
        </p>
      </LegalSection>
    </LegalDocument>
  );
}
