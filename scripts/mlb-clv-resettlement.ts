// WORK-2026121563 rule 12. Keep this entry point inert even when credentials are present.
// The former script used reversed CLV and overwrote historical settlements.
console.error('MLB CLV resettlement disabled by WORK-2026121563. No settlements were read or written.');
process.exitCode = 1;
