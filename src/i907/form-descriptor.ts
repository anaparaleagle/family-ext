// I-907 page walk, from test/fixtures/i907-online-field-dump/ (captured on a concurrent I-539 F-1 draft).

import { FormPage, check, cond, phone, radio, search, t } from "../runner/types";

export const I907_SKIP: string[] = [
  "formikFactoryUIMeta.gettingStarted.preparer.noBusiness",
  "formikFactoryUIMeta.gettingStarted.preparer.contact.noEmailAddress",
  "formikFactoryUIMeta.applicant.yourContactInformation.contactInformation.sameAsDaytimePhone",
  "applicant.yourContactInformation.contactInformation.faxNumber",
  "yourRequest.relatedCase.formNumberOfRelatedPetition",
  "yourRequest.relatedCase.classEligibilityRequested",
];

const PHYSICAL = "applicant.yourContactInformation.isMailingEqualToPhysical";

export const I907_PAGES: FormPage[] = [
  { slug: "/start/overview", title: "Overview", kind: "form", fields: [] },
  { slug: "/start/start-application", title: "Completing your form online", kind: "form", fields: [] },
  {
    slug: "/getting-started/reason-for-request",
    title: "Reason for request",
    kind: "form",
    fields: [radio("gettingStarted.reasonForRequest.reasonForRequest", ["Attorney Of Applicant"])],
  },
  {
    slug: "/getting-started/preparer-and-interpreter-information",
    title: "Preparer and interpreter information",
    kind: "form",
    fields: [
      radio("formikFactoryUIMeta.gettingStarted.preparerAndInterpreterInformation.hasHelper", ["true", "false"]),
      radio("formikFactoryUIMeta.gettingStarted.preparerAndInterpreterInformation.helper.hasPreparer", [
        "true",
        "false",
      ]),
      radio("formikFactoryUIMeta.gettingStarted.preparerAndInterpreterInformation.helper.hasInterpreter", [
        "true",
        "false",
      ]),
    ],
  },
  {
    slug: "/getting-started/preparer",
    title: "Preparer information",
    kind: "form",
    conditional: true,
    fields: [
      t("gettingStarted.preparer.name.firstName"),
      t("gettingStarted.preparer.name.lastName"),
      t("gettingStarted.preparer.business"),
      search("gettingStarted.preparer.address.country"),
      t("gettingStarted.preparer.address.addressLineOne"),
      t("gettingStarted.preparer.address.addressLineTwo"),
      t("gettingStarted.preparer.address.city"),
      search("gettingStarted.preparer.address.state"),
      t("gettingStarted.preparer.address.zipCode"),
      phone("gettingStarted.preparer.contact.daytimePhone"),
      phone("gettingStarted.preparer.contact.mobilePhone"),
      check("formikFactoryUIMeta.gettingStarted.preparer.contact.noMobilePhone"),
      t("gettingStarted.preparer.contact.emailAddress"),
    ],
  },
  {
    slug: "/about-you/your-name",
    title: "Your name",
    kind: "form",
    fields: [
      t("applicant.yourName.fullName.firstName"),
      t("applicant.yourName.fullName.middleName"),
      t("applicant.yourName.fullName.lastName"),
    ],
  },
  {
    slug: "/about-you/your-contact-information",
    title: "Your contact information",
    kind: "form",
    fields: [
      phone("applicant.yourContactInformation.contactInformation.daytimePhone"),
      phone("applicant.yourContactInformation.contactInformation.mobilePhone"),
      t("applicant.yourContactInformation.contactInformation.emailAddress"),
      t("applicant.yourContactInformation.mailingAddress.inCareOfName"),
      search("applicant.yourContactInformation.mailingAddress.country"),
      t("applicant.yourContactInformation.mailingAddress.addressLineOne"),
      t("applicant.yourContactInformation.mailingAddress.addressLineTwo"),
      t("applicant.yourContactInformation.mailingAddress.city"),
      search("applicant.yourContactInformation.mailingAddress.state"),
      t("applicant.yourContactInformation.mailingAddress.zipCode"),
      radio(PHYSICAL, ["true", "false"]),
      ...[
        search("applicant.yourContactInformation.physicalAddresses.country"),
        t("applicant.yourContactInformation.physicalAddresses.addressLineOne"),
        t("applicant.yourContactInformation.physicalAddresses.addressLineTwo"),
        t("applicant.yourContactInformation.physicalAddresses.city"),
        search("applicant.yourContactInformation.physicalAddresses.state"),
        t("applicant.yourContactInformation.physicalAddresses.zipCode"),
      ].map((f) => cond(f, { by: PHYSICAL, is: "false" })),
    ],
  },
  {
    slug: "/about-you/other-information",
    title: "Other information",
    kind: "form",
    fields: [
      t("applicant.otherInformation.alienNumber.number"),
      check("formikFactoryUIMeta.applicant.otherInformation.alienNumber.none"),
      t("applicant.otherInformation.uscisNumber.number"),
      check("formikFactoryUIMeta.applicant.otherInformation.uscisNumber.none"),
    ],
  },
  {
    slug: "/your-request/related-case/related-case-page-1",
    title: "Related case page 1",
    kind: "form",
    fields: [
      t("yourRequest.relatedCase.petitionerOrApplicantInRelatedCaseName.firstName"),
      t("yourRequest.relatedCase.petitionerOrApplicantInRelatedCaseName.middleName"),
      t("yourRequest.relatedCase.petitionerOrApplicantInRelatedCaseName.lastName"),
    ],
  },
  {
    slug: "/your-request/related-case/related-case-page-2",
    title: "Related case page 2",
    kind: "form",
    fields: [
      search("yourRequest.relatedCase2.addressOfPetitionerCompanyNamedInRelatedCase.country"),
      t("yourRequest.relatedCase2.addressOfPetitionerCompanyNamedInRelatedCase.addressLineOne"),
      t("yourRequest.relatedCase2.addressOfPetitionerCompanyNamedInRelatedCase.addressLineTwo"),
      t("yourRequest.relatedCase2.addressOfPetitionerCompanyNamedInRelatedCase.city"),
      search("yourRequest.relatedCase2.addressOfPetitionerCompanyNamedInRelatedCase.state"),
      t("yourRequest.relatedCase2.addressOfPetitionerCompanyNamedInRelatedCase.zipCode"),
    ],
  },
  {
    slug: "/additional-information/additional-information/additional-information",
    title: "Additional information",
    kind: "form",
    fields: [],
  },
  { slug: "/review-and-submit/review-your-request", title: "Review your request", kind: "review", fields: [] },
];
