// Every settings page, grouped by what it is about: the settings menu and the settings home page both read this.
import { Banknote, Bell, Building2, CalendarClock, CalendarOff, FileText, ListChecks, MessageSquareText, PhoneCall, PhoneIncoming, Route, SlidersHorizontal, Snowflake, Star, Tags, Target, Users, type LucideIcon } from "lucide-react";

export type SettingsPage = { href: string; label: string; text: string; icon: LucideIcon };
export const SETTINGS: { title: string; pages: SettingsPage[] }[] = [
  { title: "Business", pages: [
    { href: "/settings/business", label: "Business details", text: "Name, contact details, e-Transfer email and where routes start.", icon: Building2 },
    { href: "/settings/messages", label: "Messages & branding", text: "Your wording for client emails and texts, logo, colour and quick replies.", icon: MessageSquareText },
    { href: "/settings/notifications", label: "Your notices", text: "What you and the team are told about, and when.", icon: Bell },
  ] },
  { title: "Team", pages: [
    { href: "/settings/team", label: "People", text: "Each person’s profile, hours, phone and access.", icon: Users },
    { href: "/settings/goals", label: "Team goals", text: "Minutes per stop to aim for, and the share of stops done in the usual time.", icon: Target },
    { href: "/settings/time-off", label: "Time off & closed days", text: "Who is away, and days nobody works.", icon: CalendarOff },
  ] },
  { title: "Phone", pages: [
    { href: "/settings/calls", label: "Calls", text: "Who rings, what happens when nobody answers, and hold music.", icon: PhoneIncoming },
    { href: "/settings/assistant", label: "Phone assistant", text: "How it answers, what it may do and what it can tell people.", icon: PhoneCall },
  ] },
  { title: "Work", pages: [
    { href: "/settings/schedule", label: "Schedule & reminders", text: "Visit reminders and the arrival windows clients can pick.", icon: CalendarClock },
    { href: "/settings/route", label: "Route", text: "The order routes visit communities in, and minutes per stop.", icon: Route },
    { href: "/settings/snow", label: "Snow seasons", text: "The stretch a snow plan covers, and its trigger.", icon: Snowflake },
    { href: "/settings/checklists", label: "Checklists", text: "What the crew ticks off before a visit can be marked done.", icon: ListChecks },
  ] },
  { title: "Sales & money", pages: [
    { href: "/settings/price-book", label: "Price book", text: "Services and prices for quotes, jobs, invoices and online booking.", icon: Tags },
    { href: "/settings/quotes", label: "Quotes", text: "Follow-ups and templates.", icon: FileText },
    { href: "/settings/payments", label: "Invoices & payments", text: "GST, due dates, tips, cards, auto-pay and late fees.", icon: Banknote },
  ] },
  { title: "Clients", pages: [
    { href: "/settings/updates", label: "Client updates", text: "What clients are told around a visit, and what they can do themselves.", icon: MessageSquareText },
    { href: "/settings/reviews", label: "Reviews & referrals", text: "When clients are asked for a review, and what a referral is worth.", icon: Star },
    { href: "/settings/fields", label: "Custom fields", text: "Your own details on clients and properties.", icon: SlidersHorizontal },
  ] },
];
