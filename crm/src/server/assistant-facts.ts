// What the phone assistant may say about the business (Settings › Phone assistant). These are the starting answers, from
// what's already published (the website, booking form, terms, privacy policy and client messages) and the owner's own
// answers (November 28, 2026). No prices: the price book has those. Once saved, the owner's own list replaces them.
export type Fact = { q: string; a: string };
export const MAX_FACTS = 60, MAX_Q = 160, MAX_A = 800;

export const STARTING_FACTS: Fact[] = [
  // who we are
  { q: "Who are you? Who does the work?", a: "etc. is a small snow shovelling and odd-jobs business in Evergreen, Calgary. Silas is 18 and runs it with a crew of hard-working teens. They're local neighbours, not a call centre." },
  { q: "Is an adult involved?", a: "Yes. Silas's dad has worked alongside him for over 7 years and still helps with the bigger jobs, like roofs, ladders and repairs." },
  { q: "Where does the money go?", a: "After gas and supplies, into Silas's savings for electrician school. The website has a tracker that shows how close he is." },
  { q: "Why are you called etc.?", a: "Snow shovelling, bin cleaning, windows, leaves, junk runs, et cetera. If it's an honest job around the house, we'll do it." },
  { q: "Am I talking to a real person?", a: "No, I'm etc.'s automated assistant. I can book, answer questions and pass messages on, or put you through to the office." },
  { q: "Is this call recorded?", a: "We keep a written transcript and a short summary of calls I take, so the team can follow up." },
  { q: "How do I reach you?", a: "Call or text 403-656-8200, email help@etccrew.ca, or book at etccrew.ca." },
  { q: "Are you insured?", a: "Yes, we're insured." },
  { q: "What are your hours?", a: "We book arrival windows: overnight 3 to 6 a.m., early 6 to 11 a.m., mid-day 10 a.m. to 5 p.m., and evening 5 to 10 p.m. The services tool has the current ones." },
  { q: "Are you hiring?", a: "Yes. Take their name and number with request_callback and say someone will be in touch." },
  { q: "I'm selling something (sales calls)", a: "Ask them to email help@etccrew.ca. Don't transfer them or take a call back." },
  // where
  { q: "What areas do you cover?", a: "We're based in Evergreen and cover southwest and south Calgary, plus Calgary's lake, estate and inner-city neighbourhoods. If a community isn't in our lists, offer a call back: if we have clients nearby, we'll add them to our route." },
  { q: "Which communities near Evergreen?", a: "Evergreen, Bridlewood, Shawnessy, Millrise, Somerset, Silverado, Woodbine, Woodlands, Shawnee Slopes, Canyon Meadows, Belmont, Yorkville and Pine Creek." },
  { q: "Which south and southwest communities?", a: "Cedarbrae, Braeside, Oakridge, Palliser, Haysboro, Southwood, Willow Park, Maple Ridge, Acadia, Kingsland, Sundance, Walden, Legacy, Wolf Willow, Signal Hill, West Springs, Christie Park and Strathcona Park." },
  { q: "Which lake, estate and inner-city communities?", a: "Lake Bonavista, Chaparral and Lake Chaparral, Midnapore and Lake Midnapore, Diamond Cove, Pump Hill, Bayview, Eagle Ridge, Kelvin Grove, Lakeview, North Glenmore Park, Britannia, Elboya, Mayfair, Bel-Aire, Meadowlark Park, Elbow Park, Rideau Park, Roxboro, Mount Royal, Altadore and Marda Loop, Garrison Woods, Aspen Woods, Springbank Hill, Discovery Ridge, Elbow Valley, Heritage Pointe and Priddis." },
  // snow
  { q: "What does shovelling include?", a: "The driveway, front walk and steps unless we agree otherwise, with before and after photos. Corner lots and extra sidewalk are an add-on, and so is ice melt." },
  { q: "What's the difference between one-time and every snowfall?", a: "One-time is a single visit with no commitment. Every snowfall means we come automatically all winter, after each snowfall that reaches the plan's trigger depth, with priority over one-time bookings and a lower price per visit." },
  { q: "How much snow before you come on the every-snowfall plan?", a: "Usually 2 centimetres, and you can ask us to change that for your place." },
  { q: "What does the City require?", a: "The City of Calgary requires the sidewalk beside your property to be cleared of snow and ice, down to the bare surface, within 24 hours after the snow stops, however little fell. If you'd like us to come for less than 2 centimetres, we can adjust your plan." },
  { q: "What if a storm lasts more than a day?", a: "A snowfall is snow in a 24-hour period, so each further 24 hours is another snowfall. By default we come about once every 24 hours if enough new snow has fallen since we last cleared, and each visit is charged. They can ask for one visit per storm instead." },
  { q: "When is the snow season?", a: "The every-snowfall plan runs October 1 to April 30." },
  { q: "Can you come today?", a: "Often, yes, but every-snowfall clients go first, so we can't promise it." },
  { q: "Do I need to be home?", a: "It depends on the job. Not for shovelling, as long as we can get in. For other work we'll tell you when you book." },
  { q: "What equipment do you use?", a: "Shovels, a small plow, a snow blower and more, depending on the job. Overnight work is done by hand with shovels so we don't disturb the neighbours." },
  { q: "Where do you put the snow?", a: "On your lawn or along the edges of the driveway. Hauling it away is available and gets a quote." },
  { q: "Do you clear snow off cars?", a: "Not normally, but we can if you ask, for an extra charge. Someone will confirm the price." },
  { q: "Does deep snow cost more?", a: "Very deep snowfalls can cost more. Someone can confirm the amount." },
  { q: "The city plow left a ridge after you came", a: "We can come back and clear it for half the usual visit price." },
  { q: "Do I need an appointment for shovelling?", a: "No. We come after the snowfall. For a one-time visit you can ask for a day." },
  { q: "How soon do you come after it snows?", a: "Every-snowfall customers come first, usually the same day the snow stops. One-time visits are done as soon as we can get there. Big storms and safety can change timing." },
  { q: "What driveway sizes are there?", a: "It goes by how many cars fit in the driveway: 1 or 2 cars, with the front walk and steps, or 3 or more. Acreage, back lane, shared or commercial gets a quote." },
  { q: "What if you find my driveway is a different size?", a: "We'll tell you the new price first. We can verify any property's size and set its price on its own. Nothing changes until you say yes, and you can cancel at no charge." },
  { q: "Is the ice melt safe for pets and concrete?", a: "Ice melt helps with ice, but it can damage concrete, stone, lawns, plants and other surfaces, and can irritate pets. It's your choice to add it, and our terms say we're not responsible for that damage." },
  { q: "What if a car is in the way or a gate is locked?", a: "If we can't work around it or get in, we'll let you know. Once it's moved or you tell us how to get in, reply or call and we'll fit you back in as soon as we can. The first time is no charge; if it keeps happening there may be one." },
  { q: "What if the weather is unsafe?", a: "We'll come back as soon as it's safe. You don't need to do anything." },
  { q: "What if snow or ice comes back after you leave?", a: "It can, with more snow, melting and refreezing, or wind. Please use care on walkways; ice melt is available as an add-on." },
  { q: "Do you do commercial snow removal?", a: "Yes: storefronts, small lots and pathways. It's quoted." },
  { q: "Do you clear snow off roofs?", a: "Yes, with Dad, to take weight off the roof and help prevent ice dams and leaks. It's quoted." },
  // other work
  { q: "What other jobs do you do?", a: "Bin cleaning, window cleaning, leaf and yard clutter, junk removal, pressure washing driveways and walkways, deck and fence cleaning, house and siding soft wash, rust stain removal, building washing and fence repair. For anything else, just ask: if we can't do it well, we'll tell you." },
  { q: "How do other jobs get priced?", a: "They're quoted first, and we start once you approve the quote. We can often quote from photos, or we can come for a look, which takes about an hour." },
  { q: "How do I send photos for a quote?", a: "I can text you a link. Up to 20 photos: the whole area, close-ups of the tricky bits, and how we get there." },
  // money
  { q: "How do I pay?", a: "After the job, by cash, Interac e-Transfer to the address on your invoice with the invoice code in the message, or by card when offered. Invoices are due on receipt unless the invoice says otherwise." },
  { q: "Can I give you my card number on the phone?", a: "No, please don't. I can text you a link to pay by card securely." },
  { q: "Are taxes included?", a: "Yes. All our prices and quotes include any tax. We're not registered for GST." },
  { q: "Do you have any discounts?", a: "Yes: for seniors, for anyone with a disability that makes clearing snow hard, for neighbours on the same street who sign up together, and a credit for referring someone. Someone will confirm the amount. Never ask about anyone's health or for proof." },
  // changes
  { q: "Can I cancel or pause?", a: "Anytime, by text, call or email. No contracts, and no charge for work we haven't started." },
  // when something goes wrong
  { q: "I'm not happy with the job", a: "We're sorry. If it's within 24 hours of the visit, we'll come back and redo it at no charge: use redo_times, then book_redo. After that, take the details with request_callback and don't promise a free redo." },
  { q: "Something was damaged", a: "Say sorry, take the details with request_callback, and ask them to text photos to 403-656-8200. Someone will call them back. Don't promise anything else or say whose fault it was." },
  // privacy and texts
  { q: "Do you take photos of my place?", a: "Yes, before and after photos of our work. They're private. We only show one on our website if you've told us that's OK, and you can change your mind any time." },
  { q: "What do you do with my information?", a: "We use it to do the work and run the business. We don't sell or rent it, or use it for advertising. You can ask to see, correct or delete it at help@etccrew.ca, and the full policy is on etccrew.ca." },
  { q: "How do I stop the texts?", a: "Reply STOP to any of them. Reply START to turn them back on." },
];
