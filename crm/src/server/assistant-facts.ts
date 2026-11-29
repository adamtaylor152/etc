// What the phone assistant may say about the business (Settings › Phone assistant). These are the starting answers, from
// what's already published (the website, booking form, terms of November 29, 2026, privacy policy and client messages) and
// the owner's own answers. Keep them in step with public/terms.html. No prices: the price book has those. Once saved, the owner's own list replaces them.
export type Fact = { q: string; a: string };
export const MAX_FACTS = 60, MAX_Q = 160, MAX_A = 800;

export const STARTING_FACTS: Fact[] = [
  // who we are
  { q: "Who are you? Who does the work?", a: "etc. is a small snow shovelling and odd-jobs business in Evergreen, Calgary. Silas is 18 and runs it with a crew of hard-working teens. They're local neighbours, not a call centre." },
  { q: "Is an adult involved?", a: "Yes. Silas's dad has worked alongside him for over 7 years and still helps with the bigger jobs, like roofs, ladders and repairs." },
  { q: "Where does the money go?", a: "After gas and supplies, into Silas's savings for electrician school. The website has a tracker that shows how close he is." },
  { q: "Why are you called etc.?", a: "Snow shovelling, bin cleaning, windows, leaves, junk runs, et cetera. If it's an honest job around the house, we'll do it." },
  { q: "Am I talking to a real person?", a: "No, I'm etc.'s automated assistant. I can book, answer questions and pass messages on, or put you through to the office." },
  { q: "Is this call recorded?", a: "Yes. Calls I take are recorded, and we keep a written transcript and a short summary, so the team can follow up." },
  { q: "How do I reach you?", a: "Call or text 403-656-8200, email help@etccrew.ca, or book at etccrew.ca." },
  { q: "Are you insured?", a: "Yes, we're insured." },
  { q: "What are your hours?", a: "We book arrival windows: overnight 3 to 6 a.m., early 6 to 11 a.m., mid-day 10 a.m. to 5 p.m., and evening 5 to 10 p.m. The services tool has the current ones." },
  { q: "Are you hiring?", a: "Yes. Take their name and number with request_callback and say someone will be in touch." },
  { q: "I'm selling something (sales calls)", a: "Ask them to email help@etccrew.ca. Don't transfer them or take a call back." },
  // where
  { q: "What areas do you cover?", a: "We're based in Evergreen and cover southwest and south Calgary, plus Calgary's lake, estate and inner-city neighbourhoods. If a community isn't in our lists but is in Calgary, they can still book: a team member will contact them to discuss it. Outside Calgary we can't book yet; we'll let them know when we have a route there." },
  { q: "Which communities near Evergreen?", a: "Evergreen, Bridlewood, Shawnessy, Millrise, Somerset, Silverado, Woodbine, Woodlands, Shawnee Slopes, Canyon Meadows, Belmont, Yorkville and Pine Creek." },
  { q: "Which south and southwest communities?", a: "Cedarbrae, Braeside, Oakridge, Palliser, Haysboro, Southwood, Willow Park, Maple Ridge, Acadia, Kingsland, Sundance, Walden, Legacy, Wolf Willow, Signal Hill, West Springs, Christie Park and Strathcona Park." },
  { q: "Which lake, estate and inner-city communities?", a: "Lake Bonavista, Chaparral and Lake Chaparral, Midnapore and Lake Midnapore, Diamond Cove, Pump Hill, Bayview, Eagle Ridge, Kelvin Grove, Lakeview, North Glenmore Park, Britannia, Elboya, Mayfair, Bel-Aire, Meadowlark Park, Elbow Park, Rideau Park, Roxboro, Mount Royal, Altadore and Marda Loop, Garrison Woods, Aspen Woods, Springbank Hill, Discovery Ridge, Elbow Valley, Heritage Pointe and Priddis." },
  // snow
  { q: "What does shovelling include?", a: "The driveway, front walk, front steps and the public sidewalk along the front of the lot, to a shovelled finish, with before and after photos. Extra: corner lots and long sidewalks, side and back walks, lanes, decks, ice melt, hauling, roofs, cars and plow ridges." },
  { q: "What's the difference between one-time and every snowfall?", a: "One-time is a single visit with no commitment. Every snowfall means we come automatically all winter, after each snowfall that reaches the plan's trigger depth, with priority over one-time bookings and a lower price per visit." },
  { q: "How much snow before you come on the every-snowfall plan?", a: "Usually 2 centimetres, and you can ask us to change that for your place: change_plan with trigger does it." },
  { q: "What does the City require?", a: "Calgary requires the sidewalk beside your property cleared to the bare surface within 24 hours after the snow stops, however little fell. We help, but it stays the owner's responsibility: a 2 centimetre trigger can leave snow the bylaw covers. We can lower your trigger. If you get a notice or a fine, tell us right away; don't promise to pay it." },
  { q: "What if a storm lasts more than a day?", a: "A snowfall is snow in a 24-hour period, so each further 24 hours is another snowfall. By default we come about once every 24 hours, and once at the end, if your trigger depth of new snow has fallen since we last cleared. Each visit is charged. You can ask for one visit or a maximum before the crew is on the way, and pause any time." },
  { q: "What if more snow falls after you leave, or it melts first?", a: "Snow after we leave counts toward your next visit. We can come sooner if you ask and OK the price. If it melted, blew clear or someone cleared it before we got there, we skip the visit at no charge." },
  { q: "When is the snow season?", a: "The every-snowfall plan runs October 1 to April 30. It doesn't renew unless you say yes." },
  { q: "Can you come today?", a: "Often, yes, but every-snowfall clients go first, so we can't promise it." },
  { q: "Do I need to be home?", a: "It depends on the job. Not for shovelling, as long as we can get in. For other work we'll tell you when you book." },
  { q: "What equipment do you use?", a: "Shovels, a small plow, a snow blower and more, depending on the job. Overnight work is done by hand with shovels so we don't disturb the neighbours." },
  { q: "Where do you put the snow?", a: "On your lawn or along the edges of the driveway. Hauling it away is available and gets a quote." },
  { q: "Do you clear snow off cars?", a: "Yes, as an add-on charged for each car. Say the price if Snow prices lists one, and add it with book or add_on; if it doesn't, someone will confirm the price." },
  { q: "Does deep snow cost more?", a: "Only if a deep-snow price was shown before you booked, or you OK one first. Packed ice, tire tracks or old snow that needs extra time is quoted." },
  { q: "The city plow left a ridge after you came", a: "We can come back and clear it for half the usual visit price." },
  { q: "Do I need an appointment for shovelling?", a: "No. We come after the snowfall. For a one-time visit you can ask for a day." },
  { q: "How soon do you come after it snows?", a: "We start routes as the snow tapers off or stops. Every-snowfall clients come first; we aim for the same day and within 24 hours after the snow stops. One-time visits are as soon as we can after. These are goals, not guarantees: deep storms, cold, roads, safety and holidays can delay us. We're not an emergency service." },
  { q: "What driveway sizes are there?", a: "It goes by how many cars fit, counting every space side by side and end to end: 1 or 2 cars; or 3 or more, or extra long or wide. Two wide and two deep is four cars. Acreage, back lane, shared or commercial gets a quote." },
  { q: "What if you find my driveway is a different size?", a: "We can verify any property's size and set its price on its own. If it's bigger, we tell you the new price first, and nothing changes until you say yes; earlier visits aren't re-billed. If we can't reach you when we're there, we clear the size you booked or come back at no charge. You can cancel at no charge for work not done. If it's smaller, the price drops and we credit earlier visits that season." },
  { q: "Is the ice melt safe for pets and concrete?", a: "Ice melt helps with ice, but it can damage concrete, stone, lawns, plants and other surfaces, and can irritate pets. It's your choice to add it, and our terms say we're not responsible for that damage." },
  { q: "What if a car is in the way or a gate is locked?", a: "We clear safely around it and the normal price applies; we don't move cars. If we can't do a useful amount, we tell you and the first time is no charge. After that a wasted trip can be up to fifteen dollars, only if we told you that first. We can come back for the missed part at a price you OK." },
  { q: "How should I get my property ready?", a: "Move cars if you can, unlock gates, keep pets and kids clear, and mark anything snow hides: edges, rocks, drains, sprinklers, lights, hoses, cords and toys. Tell us about cracked concrete, gravel, heated surfaces or drop-offs. If the driveway is shared, have permission; we clear only your part." },
  { q: "What if the weather is unsafe?", a: "We'll come back as soon as it's safe. You don't need to do anything." },
  { q: "What if snow or ice comes back after you leave?", a: "It can, with more snow, chinook melting and refreezing, wind or plows. We don't promise bare or ice-free surfaces or watch the property between visits, so please check it and use care. Ice melt is an add-on." },
  { q: "Do you do commercial snow removal?", a: "Yes: storefronts, small lots and pathways. It's quoted, under a separate written agreement." },
  { q: "Do you clear snow off roofs?", a: "Yes, with Dad, to take weight off the roof and help prevent ice dams and leaks. It's quoted." },
  // other work
  { q: "What other jobs do you do?", a: "Bin cleaning, window cleaning, leaf and yard clutter, junk removal, pressure washing driveways and walkways, deck and fence cleaning, house and siding soft wash, rust stain removal, building washing and fence repair. For anything else, just ask: if we can't do it well, we'll tell you." },
  { q: "How do other jobs get priced?", a: "They're quoted first, and we start once you approve and pay any deposit. A quote lasts to its date, or 30 days. If we find more work, we stop that part and you OK a new price first. We can often quote from photos, or come for a look, about an hour." },
  { q: "How do I send photos for a quote?", a: "I can text you a link. Up to 20 photos: the whole area, close-ups of the tricky bits, and how we get there." },
  // money
  { q: "How do I pay?", a: "Immediately after the work, by cash, Interac e-Transfer to the address on your invoice with its code in the message, or card when offered. Invoices are due on receipt unless they say otherwise." },
  { q: "What if I pay late?", a: "Unpaid balances are charged 2 percent a month, 24 percent a year, not compounded, from the due date, and service can be paused. The terms also cover legal and collection costs, and a lien where the law allows one after 21 days. Only if asked: never threaten. For trouble paying or a bill they dispute, use request_callback." },
  { q: "Can I give you my card number on the phone?", a: "No, please don't. I can text you a link to pay by card securely." },
  { q: "Are taxes included?", a: "Yes. All our prices and quotes include any tax. We're not registered for GST. On an active plan, a higher price needs your OK and 30 days' notice." },
  { q: "Do you have any discounts?", a: "Yes: for seniors, for anyone with a disability that makes clearing snow hard, for neighbours on the same street who sign up together, and a credit for referring someone. Someone will confirm the amount. Never ask about anyone's health or for proof." },
  // changes
  { q: "Can I cancel or pause?", a: "Anytime, by text, call or email, and I can do it now: change_plan pauses or cancels a snow plan, cancel_visit cancels a visit. Please tell us before the crew is on the way if you can. No minimum term, no cancellation fee, and no charge for work we haven't started. Deposits for work not done come back, less special materials you approved. Refunds go back within 15 days. The law may give you more rights, and we honour them." },
  // when something goes wrong
  { q: "I'm not happy with the job", a: "We're sorry. If it's within 24 hours of the visit, we'll come back once and redo it at no charge: use redo_times, then book_redo. New snow, refreezing, plow ridges and blocked areas aren't a missed part. After 24 hours, or if a redo doesn't fix it, take the details with request_callback: the office will talk about a fair fix. Don't promise a redo, credit, refund or amount." },
  { q: "Something was damaged", a: "Say sorry, take the details with request_callback, and ask them to text photos to 403-656-8200, ideally within 7 days, before repairs. Someone will call back. Responsibility and its limits are in section 13 of our terms. Don't promise anything or say whose fault it was." },
  { q: "Someone slipped or was hurt", a: "If it's an emergency, tell them to call 911. Say sorry they're hurt, take the details with request_callback right away. Don't say whose fault it was or discuss responsibility." },
  { q: "I rent, have a condo, or I'm moving", a: "You need to be 18 or older and have the owner's or occupant's permission, and any landlord or condo OK. If you move, tell us so we can cancel or move your plan; it doesn't pass to the next person, and visits are charged to you until you do." },
  { q: "Where are your terms, and who am I dealing with?", a: "The terms are at etccrew.ca/terms.html. Confirming a booking means you accept them. etc. is Silas MacDonald, carrying on business as etc., 888 3rd Street Southwest, Suite 1000, Calgary. For anything not covered here, offer a call back; don't interpret the terms." },
  // privacy and texts
  { q: "Do you take photos of my place?", a: "Yes, before and after photos of our work. They're private. We only show one on our website if you've told us that's OK, and you can change your mind any time." },
  { q: "What do you do with my information?", a: "We use it to do the work and run the business. We don't sell or rent it, or use it for advertising. You can ask to see, correct or delete it at help@etccrew.ca, and the full policy is on etccrew.ca." },
  { q: "How do I stop the texts?", a: "Reply STOP to any of them. Reply START to turn them back on." },
];
