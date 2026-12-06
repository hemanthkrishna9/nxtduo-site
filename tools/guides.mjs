// Guides: helpful articles under /guides/<slug>/, each tied to one app.
// build.mjs turns each entry into a page and adds it to sitemap.xml and llms.txt.
// Keep every claim checkable. Where rules differ by state, insurer or bank, say so.

const IOS = (ct) => `https://apps.apple.com/app/apple-store/id6804763092?pt=129355701&ct=${ct}&mt=8`;
const PLAY = (ct) => `https://play.google.com/store/apps/details?id=com.nxtdue.app&referrer=utm_source%3Dnxtduo.com%26utm_medium%3Dguide%26utm_campaign%3D${ct}`;

export const guides = [
  {
    slug: "nri-parents-documents-checklist",
    app: "nxtdue",
    published: "2026-12-07",
    title: "NRI checklist: every renewal date for your parents' papers in India",
    seoTitle: "NRI Checklist: Renewal Dates for Your Parents' Papers in India",
    description: "Living abroad? A plain checklist of the insurance, vehicle, property, bank and pension dates your parents in India have each year, and how to track them from anywhere.",
    intro: "You live in Dubai, London, Toronto or New Jersey. Your parents live in India. Their health policy, car insurance, property tax and pension paperwork all have dates, and most families only notice a date once it has passed. This checklist lists the usual ones, how often they come, and what happens if one is missed.",
    ios: IOS("nxtduo-guide-nri"),
    play: PLAY("nxtduo-guide-nri"),
    sections: [
      {
        h: "Why dates slip when you live abroad",
        html: `<p>The papers are in a cupboard in India. The renewal letters go to your parents' email or post. You are the one who would sort it out, but you are in a different time zone and you only hear about it when something has already lapsed. A short list that you and your parents can both see fixes most of this.</p>`,
      },
      {
        h: "The checklist",
        html: `<p>Rules differ by state, insurer and bank. Treat this as a list of what to check, not legal advice.</p>
        <table>
          <thead><tr><th>Item</th><th>How often</th><th>If it is missed</th></tr></thead>
          <tbody>
            <tr><td><b>Health insurance</b> (parents' policy)</td><td>Every year</td><td>Most policies give a short grace period, often up to 30 days, but claims in the gap may not be paid. If the policy lapses, waiting periods for existing illnesses can start again. For older parents this is the one date not to miss.</td></tr>
            <tr><td><b>Car or two-wheeler insurance</b></td><td>Every year (some policies cover several years)</td><td>Motor cover usually stops the day it ends. Driving without third-party cover is an offence. A late renewal can need an inspection, and a gap of more than 90 days loses the no-claim bonus.</td></tr>
            <tr><td><b>PUC certificate</b> (pollution check)</td><td>From 3 months to 3 years, by the vehicle's age and emission class (rules changed in November 2026)</td><td>A fine at a traffic check, and some insurers ask for a valid PUC. An existing certificate keeps its old end date until its next renewal.</td></tr>
            <tr><td><b>Vehicle registration (RC)</b></td><td>15 years for a private vehicle, then every 5 years</td><td>An expired RC makes the vehicle illegal to drive.</td></tr>
            <tr><td><b>Driving licence</b></td><td>Renewal gaps get shorter as drivers get older</td><td>Driving on an expired licence; renewal can be harder after a long gap.</td></tr>
            <tr><td><b>Property tax</b></td><td>Every year or every half-year, by city</td><td>Penalty and interest. Some cities, such as Bengaluru, give a discount for paying early in the year.</td></tr>
            <tr><td><b>Home insurance</b></td><td>Every year</td><td>No cover for fire, flood or theft.</td></tr>
            <tr><td><b>Life insurance premiums</b></td><td>Monthly, quarterly, half-yearly or yearly</td><td>After the grace period the policy can lapse; reviving it can need medical checks.</td></tr>
            <tr><td><b>Fixed deposit maturities</b></td><td>On each FD's maturity date</td><td>Money may sit idle or renew at a rate you did not choose.</td></tr>
            <tr><td><b>Pension life certificate</b></td><td>Every year, usually in November (from October for pensioners aged 80+)</td><td>The pension can be held back until the certificate is given.</td></tr>
            <tr><td><b>Bank KYC update</b></td><td>Every few years, when the bank asks</td><td>The account can be restricted until KYC is done.</td></tr>
            <tr><td><b>Passport</b></td><td>Every 10 years for adults</td><td>Many countries need 6 months' validity to enter, so a parent's visit can be blocked.</td></tr>
            <tr><td><b>Appliance AMCs and warranties</b></td><td>Every year</td><td>A repair you would have had for free.</td></tr>
          </tbody>
        </table>`,
      },
      {
        h: "Your own India dates",
        html: `<ul>
          <li><b>Your Indian passport</b>: renew through the Indian embassy or consulate where you live; start months early.</li>
          <li><b>NRE and NRO accounts</b>: KYC updates and FD maturities, the same as above.</li>
          <li><b>Income tax return in India</b>, if you have Indian income: usually due on 31 July (later in some cases, such as business income).</li>
          <li><b>Insurance you still hold in India</b>: term life and health premiums.</li>
          <li><b>OCI or visa papers</b> for your spouse or children, if they hold another passport: check whether a new passport needs an update.</li>
        </ul>`,
      },
      {
        h: "Set it up in one evening",
        html: `<ol>
          <li><b>One video call with your parents.</b> Ask them to bring the policy papers, the RC, the property tax receipt and the bank passbooks. Write down each expiry or due date.</li>
          <li><b>Take a photo of each paper</b>, so you can find a policy number when an agent asks for it.</li>
          <li><b>Put every date in one list</b> that you, a sibling and your parents can all see.</li>
          <li><b>Choose a warning time for each date.</b> Health insurance: a month before. Property tax: before the early-payment discount ends. PUC: a week.</li>
          <li><b>Decide who does what.</b> Your parents can visit the PUC centre; you can renew insurance online from abroad.</li>
        </ol>`,
      },
      {
        h: "Doing this with NxtDue",
        html: `<p>We make <a href="/nxtdue/">NxtDue</a>, a renewal reminder app for iPhone and Android. It does the list above:</p>
        <ul>
          <li>Each date is a reminder, sorted by what is closest, with a warning time you choose. Reminders come by push notification and email.</li>
          <li>Attach the photo or PDF of each paper to its reminder. Files are private.</li>
          <li>Amounts can be in the currency you pay in: INR, USD, GBP, AED, SAR, CAD, AUD, SGD and more.</li>
          <li><b>Family sharing</b> (Premium): share one space with up to five people, so you and your parents see the same dates.</li>
        </ul>
        <p>The free plan holds 10 reminders, enough to try the most important ones. No card is needed.</p>`,
      },
    ],
    faq: [
      ["Which of my parents' renewals matters most?", "Health insurance. A lapse can restart waiting periods for existing illnesses, and that is hard to undo for older parents."],
      ["Can I renew my parents' insurance from abroad?", "Usually yes. Most insurers in India let you renew and pay online from an NRE or NRO account, and some also take international cards."],
      ["When do pensioners give the life certificate?", "Usually every November. Pensioners aged 80 and above can usually give it from 1 October. Check with the pension-paying bank."],
    ],
  },
];
