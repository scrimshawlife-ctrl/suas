import {
  ContactOr,
  DeleteAccountPath,
  LegalCrisisNotice,
  LegalDocument,
  LegalList,
  LegalSection,
} from './LegalDocument';
import { OPERATOR_NAME } from './legal-identity';

/** /privacy: the contributor's draft privacy notice (R21.8, SUAS-specs 0.14.0), public. */
export default function PrivacyPage() {
  return (
    <LegalDocument title="Privacy Notice">
      <LegalSection heading="Who we are">
        <p>
          SUAS is a peer-support request service for US Veterans. A Veteran asks for practical help,
          and another SUAS user offers to help. SUAS is run by {OPERATOR_NAME}.
          <ContactOr fallback={null}>{(link) => <> Contact us at {link}.</>}</ContactOr>
        </p>
        <p>SUAS is in early access. Features may change, and this notice will change with them.</p>
      </LegalSection>

      <LegalSection heading="Not an emergency service">
        <LegalCrisisNotice />
      </LegalSection>

      <LegalSection heading="What we collect">
        <p>We collect only what SUAS needs to work.</p>
        <LegalList>
          <li>
            <strong>Email address.</strong> You sign in with a one-time code we email to you. There
            is no password.
          </li>
          <li>
            <strong>Display name.</strong> Your first name and last initial, if you give it.
          </li>
          <li>
            <strong>County.</strong> You choose one county from the list SUAS serves. It decides
            which requests you see and who sees yours.
          </li>
          <li>
            <strong>Veteran status.</strong> You tell us that you served (self-attestation). We
            record that you did, and when.
          </li>
          <li>
            <strong>Requests.</strong> What you ask for: the category, a short summary, timing, the
            day you need help by and the time of day, a meeting place and a destination if the
            request needs one. If you use the intake assistant, we keep the draft it helps you build
            and what it last suggested.
          </li>
          <li>
            <strong>Chat messages</strong> between a Veteran and their helper on a request.
          </li>
          <li>
            <strong>Check-in answers</strong>, if you complete a check-in.
          </li>
          <li>
            <strong>Help records.</strong> Notes a helper keeps about the help, such as a contact
            log, follow-ups and a wrap-up.
          </li>
          <li>
            <strong>Trusted contacts</strong>, if you add any: their email address and how you
            describe them to us (for example &ldquo;brother&rdquo;).
          </li>
          <li>
            <strong>Sign-in and security logs.</strong> Sign-in attempts and outcomes, sessions and
            rate-limit counters.
          </li>
          <li>
            <strong>Audit records.</strong> A record of important actions, such as sign-in,
            accepting a request or deleting an account. Most hold IDs, not your words.
          </li>
        </LegalList>
        <p>
          We do not ask for your Social Security number, medical history, diagnoses or service
          records. We do not track your location.
        </p>
      </LegalSection>

      <LegalSection heading="How we use it">
        <LegalList>
          <li>To sign you in and keep your account secure.</li>
          <li>
            To show your request to people who may help, and to connect you with the helper you
            approve.
          </li>
          <li>
            To send email: sign-in codes, trusted-contact invitations and notices about your
            requests.
          </li>
          <li>
            To keep people safe: to show crisis resources, to limit abuse, and to investigate
            misuse.
          </li>
          <li>To run and fix the service.</li>
        </LegalList>
        <p>
          We do not sell your data. We do not show ads. We do not use advertising or third-party
          analytics trackers.
        </p>
      </LegalSection>

      <LegalSection heading="AI assistance">
        <p>
          Two features use an AI model. Both are optional, and a person always decides what is sent.
        </p>
        <LegalList>
          <li>
            <strong>Intake assistant.</strong> When a Veteran types what they need, a model may
            suggest how to fill in the request. Only the Veteran&rsquo;s submit creates a request.
          </li>
          <li>
            <strong>Chat assist for helpers.</strong> In a chat, the helper may ask the model to
            suggest a reply or to summarise the conversation. The helper edits and sends every
            message. Nothing is sent automatically.
          </li>
        </LegalList>
        <p>How this works:</p>
        <LegalList>
          <li>
            The model is Qwen3 32B, run on Amazon Bedrock by Amazon Web Services (AWS) in the US
            (us-east-2 region).
          </li>
          <li>AWS states that Bedrock does not store prompts or use them to train models.</li>
          <li>
            SUAS does not log or store the text sent to the model or its reply, except a suggestion
            the helper chooses to send, which becomes an ordinary chat message.
          </li>
          <li>
            Text is checked in code against a list of crisis phrases first. Text that matches is
            never sent to the model; SUAS shows crisis resources instead.
          </li>
          <li>
            While chat assist is on, the Veteran&rsquo;s chat shows this line: &ldquo;Your helper
            may use an AI assistant that reads this chat to suggest replies. Messages are always
            sent by your helper.&rdquo;
          </li>
          <li>The model makes no safety decision and never acts on its own.</li>
        </LegalList>
      </LegalSection>

      <LegalSection heading="Who can see what">
        <LegalList>
          <li>
            <strong>Other signed-in users in your county</strong> see an open request&rsquo;s
            category, county, short summary, and the day and time of day you need help by. After 30
            minutes, users in bordering counties see it too. They do not see your name, meeting
            place or destination.
          </li>
          <li>
            <strong>A helper who accepts your request</strong> also sees its timing.
          </li>
          <li>
            <strong>After you approve that helper</strong>, they also see your display name, meeting
            place and destination, and the two of you can chat. You can decline a helper instead.
          </li>
          <li>
            <strong>Trusted contacts</strong> see only what you grant them.
          </li>
          <li>
            <strong>SUAS operators</strong>, who run the service. During early access there is no
            administrator sign-in in the app; operators reach data only through the hosting account
            to run, fix and secure the service.
          </li>
        </LegalList>
        <p>Helpers are other SUAS users, not SUAS staff.</p>
      </LegalSection>

      <LegalSection heading="Service providers">
        <LegalList>
          <li>
            <strong>Amazon Web Services</strong> hosts SUAS, its database and its backups in the US,
            and runs the AI model (Amazon Bedrock).
          </li>
          <li>
            <strong>Resend</strong> sends our email. It receives your email address and the message.
          </li>
        </LegalList>
        <p>They process data for us to run SUAS.</p>
        <p>
          We share information with others only if the law requires it or to protect someone&rsquo;s
          safety.
        </p>
      </LegalSection>

      <LegalSection heading="How long we keep it">
        <LegalList>
          <li>We keep your account and its data until you delete your account.</li>
          <li>
            Audit records and records of events, holding IDs only, are kept after deletion for
            security. They do not hold your email address.
          </li>
          <li>Application logs are kept for about 30 days.</li>
          <li>
            Database backups roll off after about 7 days, so deleted data may remain in a backup for
            up to that long.
          </li>
        </LegalList>
      </LegalSection>

      <LegalSection heading="Deleting your account">
        <p>
          In the app, go to <DeleteAccountPath />.
        </p>
        <p>When you delete your account, SUAS:</p>
        <LegalList>
          <li>ends all your sessions and closes the account;</li>
          <li>blanks your email address, phone number and display name;</li>
          <li>
            removes your sign-in codes, your notification addresses and your trusted-contact
            invitations;
          </li>
          <li>
            releases any Veteran-confirmation fingerprint, so the details can be used on another
            account.
          </li>
        </LegalList>
        <p>
          Requests and chat messages you sent are not erased: they stay linked to the closed
          account, without your name or email address, and a chat stays visible to the other person
          in it.
          <ContactOr fallback={null}>
            {(link) => <> You can also ask us to delete your account at {link}.</>}
          </ContactOr>
        </p>
      </LegalSection>

      <LegalSection heading="Security">
        <p>
          We protect data with encryption in transit (TLS) and encryption at rest for the database
          and backups. Access is limited by role, and there is no administrator sign-in in the app
          during early access. Your session is kept in your browser&rsquo;s session storage, not in
          a cookie. No system is perfectly secure.
        </p>
      </LegalSection>

      <LegalSection heading="Veteran confirmation with VA">
        <p>
          Today you confirm Veteran status by telling us that you served. SUAS may later offer
          confirmation with the US Department of Veterans Affairs. If it does, we will update this
          notice first and show a separate notice before you send anything to VA.
        </p>
      </LegalSection>

      <LegalSection heading="Age and location">
        <p>
          SUAS is for adults 18 and over in the United States. Today it serves a set list of
          California counties.
        </p>
      </LegalSection>

      <LegalSection heading="HIPAA">
        <p>SUAS does not claim to be a HIPAA-covered service; this is under review (D-006).</p>
      </LegalSection>

      <LegalSection heading="Changes to this notice">
        <p>
          We will post changes here and update the date at the top. If a change is significant, we
          will tell you by email or in the app before it takes effect.
        </p>
      </LegalSection>

      <LegalSection heading="Contact">
        <p>
          <ContactOr fallback="A contact address for privacy questions will be published on this page.">
            {(link) => <>Questions or requests: {link}.</>}
          </ContactOr>
        </p>
      </LegalSection>
    </LegalDocument>
  );
}
