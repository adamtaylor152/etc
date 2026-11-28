// What the phone assistant may say about the business (Settings › Phone assistant). These are the starting answers, from
// the website's FAQ, service area and terms; once saved, the owner's own list replaces them.
export type Fact = { q: string; a: string };
export const MAX_FACTS = 40, MAX_Q = 160, MAX_A = 600;

export const STARTING_FACTS: Fact[] = [
  { q: "What areas do you cover?", a: "We're based in Evergreen and cover southwest and south Calgary, plus lake, estate and inner-city communities like Lake Bonavista, Mount Royal, Elbow Park, Britannia, Aspen Woods and Springbank Hill. If someone's community isn't one of those, take their address for a call back: if we have clients nearby, we can add them to the route." },
  { q: "How soon do you come after it snows?", a: "Every-snowfall customers come first, usually the same day the snow stops. One-time visits are done as soon as we can get there." },
  { q: "Do I need an appointment for shovelling?", a: "No. We come after the snowfall. Other services start with a free on-site look at a time they pick, or we can quote from photos." },
  { q: "What does shovelling include?", a: "The driveway, front walk and steps unless we agree otherwise. Ice melt is an add-on." },
  { q: "When does the every-snowfall plan come out?", a: "After each snowfall that reaches the plan's trigger depth." },
  { q: "How do I pay?", a: "After the job, by cash or Interac e-Transfer, or by card from the link we text or email." },
  { q: "Are taxes included?", a: "Yes. All prices include tax, so $35 is $35." },
  { q: "Can I cancel or pause?", a: "Anytime, by text, call or email. No contracts, and no charge for work we haven't started." },
  { q: "How do other jobs get priced?", a: "They're quoted first, and we start once the quote is approved." },
  { q: "What if snow or ice comes back after you leave?", a: "It can, with more snow, melting and refreezing, or wind. Please use care on walkways; ice melt is available as an add-on." },
  { q: "Who does the work? Is an adult involved?", a: "Silas is 18 and runs it with a crew of hard-working teens. His dad has worked alongside him for over 7 years and helps with bigger jobs like roofs, ladders and repairs." },
  { q: "Where does the money go?", a: "After gas and supplies, into Silas's savings for electrician school." },
  { q: "Do you take photos?", a: "Yes, before and after photos of our work." },
  { q: "How do I reach you?", a: "Call or text 403-656-8200, or email help@etccrew.ca." },
];
