import { noul, score } from "facetdb";
import { pack } from "facetdb/plugin";

/**
 * The lead qualification pack: four questions on an enquiry from a contact or demo-request form,
 * its `company`, `role` and `message`. It reads no name and no email address: a pack reads only
 * what its questions need, and none of them needs who the person is. A project copies the questions
 * as ordinary questions ("Start from a pack"), so nothing here is referenced after that. The
 * wording is written for a System One model (the `typesafe-ai` skill): one judgment per question
 * with its criteria in its wording, each criterion a situation a person can see in the enquiry, the
 * borderline left to fall between the sides, no counting, no dates compared, at most one negation
 * per sentence. "Our product" is the product of the company the form belongs to, so a vendor's
 * pitch for its own service never reads as the product the question asks about. The committed
 * sample was written beside this wording by the same hand, so it is no blind test of it: the unit
 * test only keeps the two from sharing a quoted phrase or a run of four words, and a project's own
 * `facetdb test` is what measures the pack on its enquiries.
 * - `buyer_inquiry` asks whether the sender's organization could use the product. Its no side names
 *   the five kinds of enquiry a sales inbox gets from people who will buy nothing: a vendor
 *   pitching its own service, a job applicant, a student, spam, and an existing customer's support
 *   question. A customer who wants more of the product is on the yes side, and so is a reseller or
 *   a consultant buying for a client, since either would bring the product into an organization's
 *   work.
 * - `buying_stage` is a score whose levels are situations, each read on its own and kept apart in
 *   their words: it asks to buy nothing; it asks for general information with no question about
 *   the sender's own case; it weighs the product for an organization (a trial, a demo, a feature,
 *   the fit, the cost, a comparison); it wants to buy now (a quote, a contract, an order form, a
 *   start date, or a decision already made). A bare price question is a sender weighing the product, not one ready to buy, so the cost sits under
 *   `evaluating` and `ready_to_buy` names only what a sender asks for once they mean to buy.
 * - `decision_maker` asks whether `role` and `message` show that the person decides on or approves
 *   the purchase. Someone looking on a manager's behalf is its no side, the case that confuses, and
 *   so is an enquiry about something other than buying (a pitch, a job application, spam).
 * - `budget_stated` asks whether the enquiry says there is a budget or names an amount. Asking what
 *   the product costs is its no side, as is a fee a vendor quotes for its own service.
 *
 * Whether a lead fits the product depends on the product, so the pack asks nothing about it: a
 * project adds its own question, and names its product in place of "our product" wherever the model
 * needs to know what it is. Stakes: all four are low, since each answer sorts or ranks an enquiry
 * that a person reads: 0.70 and 0.30 for the yes-or-no questions, confidence 0.50 for
 * `buying_stage`. A project that discards an enquiry on a `buyer_inquiry` no should set that
 * question's stakes to high, as the description says. No question carries its own thresholds: they
 * follow from the stakes, so the defaults are the ones a project sees.
 */
export const leads = pack({
  description:
    "Lead qualification: four questions on an enquiry from a contact or demo-request form, read from `company`, `role` and `message`. The pack reads no name and no email address. The buyer_inquiry question asks whether the sender would bring the product into an organization's work, their own or, for a reseller or a consultant, a client's, rather than a vendor pitching its own service, a job applicant, a student, spam or an existing customer's support question. The buying_stage question places the enquiry at not_buying, researching, evaluating or ready_to_buy; a question about the price is evaluating. The decision_maker question asks whether the sender decides on or approves the purchase, and the budget_stated question whether the enquiry says there is a budget or names an amount. Whether a lead fits a product depends on the product, so a project adds its own question for that. Where the model needs to know what the product is, a project should name it in the questions in place of \"our product\". Each question's thresholds follow from its stakes and the pack sets none of its own. All four are low stakes: the yes-or-no questions decide yes at 0.70 or above and no at 0.30 or below, buying_stage decides its level at confidence 0.50 or above, and everything between goes to review. A project that discards an enquiry on a buyer_inquiry no should set that question's stakes to high.",
  reads: ["company", "role", "message"],
  questions: {
    buyer_inquiry: noul(
      "Is the enquiry in `company`, `role` and `message` from someone looking to bring our product into an organization's work?",
      {
        stakes: "low",
        criteria: {
          true: "The sender writes about bringing our product into an organization's work: their own business, team or public body, or, for a reseller or a consultant, the clients they serve. They ask what it does for work like theirs, ask for a demo, a trial or a price, or want more of it where it is already in use.",
          false:
            "The sender writes for another reason: a vendor or an agency pitching a service of its own, a job applicant, a student asking for help with coursework or research, spam or a message sent in bulk, or an existing customer asking for help with a problem in the product they already use.",
        },
      },
    ),
    buying_stage: score(
      "How close is the sender of the enquiry in `company`, `role` and `message` to buying our product?",
      [
        {
          name: "not_buying",
          description:
            "The sender asks to buy nothing: the enquiry is a pitch for a service of their own, a job application, coursework, spam, or a support question about something they already use.",
        },
        {
          name: "researching",
          description:
            "The message asks for general information, such as what the product does, which kinds of organizations use it or where to read more, with no question about the sender's own case.",
        },
        {
          name: "evaluating",
          description:
            "They weigh our product for an organization's use: a trial, a demo, a feature, how it would fit their setup, the price or what it would cost them, or a comparison with other options.",
        },
        {
          name: "ready_to_buy",
          description:
            "The person wants to buy now: they ask for a quote, a contract, an order form or a start date, or say they have decided to buy.",
        },
      ],
      { stakes: "low" },
    ),
    decision_maker: noul(
      "Do `role` and `message` show that the sender decides on or approves buying our product for their organization?",
      {
        stakes: "low",
        criteria: {
          true: "The role is one that controls spending for the organization or its area of work, such as an owner, a founder, a chief executive, a director or the head of a department, or the message says the sender makes the call or signs off on it.",
          false:
            "The sender gathers options for someone else to decide, for example because their manager asked them to, or their role uses or assesses tools, such as an analyst, an engineer, an assistant or a student, and the message is silent on who decides, or the enquiry is about something other than buying our product, such as a pitch for their own service, a job application or spam.",
        },
      },
    ),
    budget_stated: noul(
      "Does the enquiry in `message` say there is a budget for this purchase, or name an amount the sender's organization can spend?",
      {
        stakes: "low",
        criteria: {
          true: "The message says money is set aside or approved for a tool like this, or gives a figure, a range or a ceiling for what the organization will pay.",
          false:
            "The message asks what the product costs or asks for a quote, or mentions money only as a price, such as a fee the sender charges for a service of their own, and says nothing about what the organization has to spend.",
        },
      },
    ),
  },
});
