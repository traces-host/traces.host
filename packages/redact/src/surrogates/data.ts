/**
 * Word lists for synthetic replacements. Curated for this project: common given names and
 * surnames from many cultures (names are facts, not creative works), invented organization
 * parts, and generic place/street words. Entries contain only ASCII letters so synthetic
 * values are safe inside JSON strings, shell commands, slugs and identifiers.
 */

function words(s: string): readonly string[] {
  return s.split(/\s+/).filter(Boolean);
}

export const FIRST_NAMES = words(`
  Aaliyah Abdul Ada Adebayo Adriana Ahmed Aiko Aisha Akira Alejandro Alessandro Alina Amara Amina
  Amir Ana Anders Andrei Anika Anjali Arjun Astrid Ayesha Beatriz Benedikt Bilal Bongani Bruno
  Camila Carmen Catalina Chen Chiara Chidi Chloe Darius Dmitri Elena Elif Emeka Emil Esther Farah
  Fatima Felipe Freya Gabriel Giulia Hana Hannah Haruto Hassan Helena Hiroshi Ibrahim Ines Ingrid
  Isabel Ivan Jamal Javier Jin Joao Jonas Julia Kai Kamala Karim Kateryna Kenji Kofi Lars Layla
  Leila Lena Liam Lina Luca Lucia Mai Malik Marco Mariam Mateo Maya Mei Mehmet Mia Mikael Mina
  Ming Nadia Naveen Nia Nikolai Nina Noah Nora Oluwaseun Omar Oscar Pablo Paolo Pavel Priya Rafael
  Rahul Rania Ravi Rosa Rui Sakura Samir Sana Santiago Sara Sasha Selin Sergei Shira Siddharth
  Sofia Sota Sven Tariq Tendai Thandiwe Theo Tomas Valentina Vera Victor Wei Yara Yasmin Yuki
  Yusuf Zainab Zara Zoe
`);

export const LAST_NAMES = words(`
  Abara Acheampong Adeyemi Aguilar Ahmadi Alvarez Andersson Arslan Asante Bakshi Banerjee Barros
  Bauer Becker Bianchi Bjork Bondarenko Castillo Chatterjee Chaudhry Chen Costa Cruz Dahl Dang
  Delgado Demir Diallo Dimitrov Eriksen Esposito Farouk Ferrari Fischer Fonseca Fujimoto Gallo
  Garcia Gomez Gupta Haddad Hakimi Halvorsen Hansen Hashemi Herrera Hoang Horvat Hosseini Ibarra
  Ishikawa Ivanova Jansen Jovanovic Kang Kapoor Karimi Kaya Kowalski Kruger Kumar Lambert Larsen
  Lindqvist Lopez Lucero Mahlangu Mendes Mensah Moreau Morales Moretti Murata Nakamura Navarro
  Nguyen Nilsen Novak Nowak Obi Odhiambo Okafor Okonkwo Oliveira Ortega Osei Ozturk Park Patel
  Pereira Petrov Pham Quispe Rahman Ramos Reyes Ribeiro Rojas Romano Rossi Sahin Salazar Santos
  Sato Schmidt Schneider Sharma Shapiro Silva Singh Sokolov Soto Suzuki Takahashi Tanaka Torres
  Tran Urbano Vargas Vasquez Vogel Volkov Wagner Watanabe Weber Wojcik Yamamoto Yilmaz Yoshida
  Zhang Zhou Zielinski
`);

export const ORG_ADJECTIVES = words(`
  Amber Arcadia Ashgrove Aster Azure Blue Bright Cedar Clear Cobalt Copper Crest Crimson Deep
  Ember Evergreen Falcon Fern Golden Granite Harbor Hollow Indigo Iron Juniper Keystone Lumen
  Maple Meadow Meridian Nimbus North Oak Onyx Opal Orchid Pine Quarry Quill Rapid River Sable
  Saffron Silver Slate Solstice Spruce Summit Tidal True Umber Vantage Velvet Willow Zephyr
`);

export const ORG_NOUNS = words(`
  Analytics Bridge Circuit Collective Dynamics Field Forge Foundry Gate Grove Harbor Hive Labs
  Ledger Line Loop Mesh Mill Motion Orbit Path Peak Point Pulse Signal Spark Sphere Stack Stone
  Studio Systems Tide Trail Vector Wave Works Yard
`);

export const ORG_SUFFIXES = words(`
  Group Partners Holdings Industries Collective Company Consulting Technologies Ventures Labs
`);

export const PLACE_FIRST = words(`
  Alder Ash Birch Cedar Clear Copper Elm Fair Fox Glen Granite Green Hazel Iron Lake Laurel Maple
  Mill North Oak Pine Red Rock Silver Spring Stone Sun West Willow
`);

export const PLACE_SECOND = words(`
  Bay Bend Brook Creek Crossing Falls Ford Grove Harbor Heights Hill Hollow Lake Landing Meadow
  Mills Park Point Ridge Springs Vale Valley View Woods
`);

/** Real but large, non-identifying cities (with US state for US-style addresses). */
export const US_CITIES: readonly (readonly [string, string, string])[] = [
  ["Portland", "OR", "972"],
  ["Austin", "TX", "787"],
  ["Denver", "CO", "802"],
  ["Columbus", "OH", "432"],
  ["Raleigh", "NC", "276"],
  ["Madison", "WI", "537"],
  ["Sacramento", "CA", "958"],
  ["Tucson", "AZ", "857"],
  ["Omaha", "NE", "681"],
  ["Richmond", "VA", "232"],
  ["Boise", "ID", "837"],
  ["Albany", "NY", "122"],
  ["Spokane", "WA", "992"],
  ["Savannah", "GA", "314"],
  ["Lexington", "KY", "405"],
  ["Burlington", "VT", "054"],
  ["Tulsa", "OK", "741"],
  ["Rochester", "MN", "559"],
  ["Durham", "NC", "277"],
  ["Pittsburgh", "PA", "152"],
];

export const WORLD_CITIES = words(`
  Lisbon Porto Valencia Lyon Turin Hamburg Leipzig Utrecht Ghent Aarhus Tampere Gdansk Brno Graz
  Krakow Bergen Malmo Cork Bristol Leeds Montreal Calgary Halifax Curitiba Medellin Valparaiso
  Accra Nairobi Kigali Durban Pune Kochi Osaka Sapporo Busan Taichung Cebu Penang Perth Hobart
  Wellington Dunedin
`);

export const STREET_NAMES = words(`
  Alder Aspen Birch Briar Cedar Chestnut Clover Cypress Dogwood Elm Fern Hawthorn Hazel Hickory
  Holly Juniper Laurel Linden Magnolia Maple Meadow Mulberry Oak Orchard Pine Poplar Primrose
  Redwood Rowan Sequoia Spruce Sycamore Tamarack Walnut Willow Yarrow
`);

export const STREET_SUFFIXES = words(
  `Street Avenue Road Lane Drive Court Way Place Terrace Boulevard`,
);

export const DE_STREETS = words(`
  Lindenstrasse Ahornweg Birkenallee Eichenweg Gartenstrasse Rosengasse Bergstrasse Wiesenweg
  Kastanienallee Muehlenweg
`);
export const DE_CITIES: readonly (readonly [string, string])[] = [
  ["10115", "Berlin"],
  ["20095", "Hamburg"],
  ["50667", "Koeln"],
  ["04109", "Leipzig"],
  ["01067", "Dresden"],
];

export const FR_STREETS = words(`
  des_Lilas des_Tilleuls du_Moulin des_Acacias de_la_Fontaine des_Peupliers du_Parc des_Vignes
`).map((s) => s.replace(/_/g, " "));
export const FR_CITIES: readonly (readonly [string, string])[] = [
  ["69002", "Lyon"],
  ["31000", "Toulouse"],
  ["44000", "Nantes"],
  ["33000", "Bordeaux"],
  ["67000", "Strasbourg"],
];

/** Repo-ish words for synthetic repository and package names. */
export const REPO_WORDS = words(`
  api app atlas beacon bridge cache cli client core courier dash deploy docs engine gateway graph
  harbor hub index infra kit ledger lens loader mesh monitor notes orbit pipeline portal proxy
  queue relay runner scheduler sdk server service shell signal sync tools tracker ui vault web
  worker
`);

/** Subdomain labels for synthetic hostnames. */
export const HOST_LABELS = words(`
  api app build ci db dev git mail staging vpn web worker ops edge cache auth
`);

/** Syllables for pronounceable invented words (deny-list terms, manual redactions). */
export const SYLLABLES = words(`
  ba bel bor ca cel cor da del dor fa fen gal ka kel kes lo lor ma mer mi mor na nel no ra ren
  ri ro sa sel sor ta tel tor va vel vor xen za zel
`);

export const RESERVED_EMAIL_DOMAINS = ["example.com", "example.org", "example.net"] as const;

/** Stripe-documented test card numbers per brand (never chargeable). */
export const TEST_CARD_NUMBERS: Record<string, readonly string[]> = {
  visa: ["4242424242424242", "4111111111111111", "4012888888881881", "4000056655665556"],
  mastercard: ["5555555555554444", "5105105105105100", "2223003122003222", "5200828282828210"],
  amex: ["378282246310005", "371449635398431"],
  discover: ["6011111111111117", "6011000990139424"],
  jcb: ["3566002020360505"],
  diners: ["3056930009020004", "36227206271667"],
  unionpay: ["6200000000000005"],
};

/** Example IBANs published in the SWIFT IBAN registry (documentation values). */
export const EXAMPLE_IBANS: Record<string, string> = {
  GB: "GB82WEST12345698765432",
  DE: "DE89370400440532013000",
  FR: "FR1420041010050500013M02606",
  ES: "ES9121000418450200051332",
  IT: "IT60X0542811101000000123456",
  NL: "NL91ABNA0417164300",
  BE: "BE68539007547034",
  CH: "CH9300762011623852957",
  AT: "AT611904300234573201",
  SE: "SE4550000000058398257466",
  IE: "IE29AIBK93115212345678",
  PL: "PL61109010140000071219812874",
  PT: "PT50000201231234567890154",
  DK: "DK5000400440116243",
  FI: "FI2112345600000785",
  NO: "NO9386011117947",
};
