# RESO Data Dictionary and HUD FMR rule: what was verified

Internal note. Checked 2026-11-21 against primary sources. This backs `src/intake/adapters/reso.ts` and `src/intake/fmr.ts`.

## Sources read

- RESO Data Dictionary field pages at https://dd.reso.org/ (for example https://dd.reso.org/DD2.0/Property/PetsAllowed/) and the official workbooks for versions 1.7, 2.0 and 2.1 from github.com/RESOStandards/transport (references/dd/).
- HUD FY 2027 Fair Market Rent notice, 91 FR 56156, September 1, 2026: https://www.govinfo.gov/content/pkg/FR-2026-09-01/html/2026-17891.htm
- HUD FY 2026 notice, 90 FR 41096, August 22, 2025: https://www.govinfo.gov/content/pkg/FR-2025-08-22/html/2025-16060.htm

## RESO: confirmed

- Version status: 2.1 is the current certification version (approved October 5, 2026). 2.0 dates from October 2023. 1.7 is legacy.
- All fields the adapter reads exist in the Property resource in 1.7, 2.0 and 2.1: ListingKey, StandardStatus, PropertyType, ListPrice, BedroomsTotal, Latitude, Longitude, UnparsedAddress, StreetNumber, StreetName, StreetSuffix, UnitNumber, City, StateOrProvince, PostalCode, PetsAllowed, AccessibilityFeatures, ListAgentFullName, ListAgentEmail, ListAgentPreferredPhone.
- Added 2026-11-21: the adapter also reads StreetDirPrefix and StreetDirSuffix. Both are in the Property resource in Data Dictionary 2.0 (dd.reso.org), type "String List, Single", lookup StreetDirection (E, N, NE, NW, S, SE, SW, W). StreetName is defined there as "The street name portion of a listed property's street address." and does not say it carries the direction. The 1.7 and 2.1 pages were not read for these two fields.
- StandardStatus includes "Active". PropertyType includes "Residential Lease". PropertyType, PetsAllowed and AccessibilityFeatures are open lookups, so a feed may send local values.
- PetsAllowed values (1.7, 2.0): Breed Restrictions, Call, Cats OK, Dogs OK, No, Number Limit, Size Limit, Yes. "Yes" is defined as "All pets are allowed." Version 2.1 adds Birds OK and See Remarks.
- AccessibilityFeatures has 35 standard values. The three the adapter maps exist with this exact spelling: Accessible Approach with Ramp, Accessible Kitchen, Accessible Full Bath.

## RESO: fields behind the unit details

Checked 2026-11-21 against the Data Dictionary workbooks and JSON for 1.7, 2.0 and 2.1 (RESOStandards/transport, references/dd/), with live dd.reso.org pages opened for a sample. All fields below exist in the Property resource in all three versions. Every lookup is "Open with Enumerations": a feed may add local values.

- BathroomsTotalInteger: "The simple sum of the number of bathrooms. For example, for a property with two full bathrooms and one half bathroom, the Bathrooms Total Integer would be 3." So a half bath counts as one. Not used.
- BathroomsFull, BathroomsHalf, BathroomsThreeQuarter, BathroomsOneQuarter, BathroomsPartial: numbers. BathroomsPartial "should not be used in combination with the BathroomsOneQuarter or BathroomsHalf fields".
- LivingArea: "The total livable area within the structure." No unit in the definition. LivingAreaUnits (lookup AreaUnits): Square Feet, Square Meters. No default unit found.
- AvailabilityDate: date. "The date the property will be available for possession/occupation."
- Furnished: Furnished, Negotiable, Partially, Unfurnished.
- LeaseTerm: "A pick list of lengths that represent the length of the lease". Values in 1.7 and 2.0: 12 Months, 24 Months, 6 Months, Month To Month, Negotiable, None, Other, Renewal Option, Short Term Lease, Weekly. Version 2.1 adds 3 Months and 9 Months.
- OwnerPays: "A list of expenses for the property paid for by the owner as opposed to the tenant". 29 values in 1.7 and 2.0, including All Utilities, Electricity, Gas, Water, Sewer, Trash Collection, None, Other, See Remarks. Version 2.1 adds Gardener and Internet. TenantPays has the same list with "Roof" in place of "Roof Maintenance".
- ParkingTotal: number. "The total number of parking spaces included in the sale." The wording says sale although the field applies to leases.
- YearBuilt: number, four digits by convention.
- PropertySubType: 28 values in 1.7, 31 in 2.0 and 2.1. Dwelling values: Apartment, Cabin, Condominium, Duplex, Manufactured Home, Manufactured On Land, Mobile Home, Own Your Own, Quadruplex, Single Family Residence, Stock Cooperative, Townhouse, Triplex.
- EntryLevel: number. "...the level within the structure ... where the main entry to the dwelling is located." No statement of which number is the ground floor. Not read.
- The metadata also defines a second spelling of each lookup value without spaces (SquareFeet, TwelveMonths). The adapter reads the spaced form only, as it does for the fields read earlier. A feed that sends the other form needs a change.

## RESO: the time a record was last changed (read 2026-11-23)

Sources: https://dd.reso.org/DD2.0/Property/ModificationTimestamp/ , https://dd.reso.org/DD1.7/Property/ModificationTimestamp/ , https://dd.reso.org/DD2.0/Property/StatusChangeTimestamp/ , https://www.reso.org/knowledge-base/data-topics-faq/ , https://transport.reso.org/proposals/web-api-core (Web API Core 2.1.0).

Confirmed from the text:

- `ModificationTimestamp` is in the Property resource in Data Dictionary 1.7 and 2.0: "The transactional timestamp automatically recorded by the MLS system representing the date/time the listing was last modified." Type Timestamp, maximum length 27.
- Data Topics FAQ: "Every RESO resource has a ModificationTimestamp field, which is required for certification", it "should be updated every time a record is created or updated", and "ModificationTimestamp should be used for replication of data".
- The same FAQ: "Some providers have additional fields in order to preserve the modification timestamp in the originating system." So a platform that passes a feed on may put its own time in this field.
- `StatusChangeTimestamp` is "the date/time the listing's status was last changed". Its page showed adoption by 294 of 420 systems. The adapter does not read it: it is not on every feed and it does not move when rent or details change.
- Web API Core 2.1.0 maps Timestamp to Edm.DateTimeOffset in ISO 8601. Its examples carry `Z` or `+00:00`, with optional milliseconds.

Not found, and what we did:

- **No statement that the time never moves backwards.** Intake ignores a record older than one already received, so a true update stamped older is lost without anyone being asked (`docs/ASSUMPTIONS.md`).
- **No sentence requiring an offset on the timestamp.** The adapter takes a time with no `Z` or offset as not stated.
- **Nothing on whether a change to photos or remarks alone moves the time.**

Not read: about the last 73,000 characters of the Core specification, the Data Dictionary 2.1 page for the field, and the certification rules themselves. No real feed's timestamps have been seen.

## RESO: not confirmed, and what we did about it

- **ListPrice as monthly rent is convention, not a RESO rule.** The definition has no rent wording, and the dictionary has no residential rent field. Version 2.1 applies LeaseAmountFrequency to residential leases. The adapter refuses a record whose LeaseAmountFrequency is present and not "Monthly". When the field is absent the adapter assumes monthly. Each real feed must be checked on this point before use.
- **No field or value marks a vacation rental, corporate housing or short-term rental.** The nearest signals are LeaseTerm "Short Term Lease" and Furnished, and neither says what Direct Lease policy needs to know. The adapter therefore cannot find Direct Lease property in an MLS feed. It classifies every MLS lease listing as an ordinary rental.

## HUD FMR: confirmed

- "HUD derives FMRs for units with more than four bedrooms by adding 15 percent to the four-bedroom FMR for each extra bedroom. For example, the FMR for a five-bedroom unit is 1.15 times the four-bedroom FMR, and the FMR for a six-bedroom unit is 1.30 times the four-bedroom FMR." Same text in the FY 2026 and FY 2027 notices.
- Single-room occupancy units are 0.75 times the zero-bedroom FMR. Not implemented: the registry has no single-room unit type.
- The notice does not state a rounding rule for the derived amounts. The code rounds to the nearest cent.

## HUD FY 2027 data files: what was examined

Downloaded by hand from https://www.huduser.gov/portal/datasets/fmr.html (2027, Data and Documents tabs) on 2026-11-21 and kept in `data/hud/`. This backs `src/intake/hud-fmr/` and `data/hud/fy2027-fmr.json`.

- `FY27_FMRs.xlsx` ("County Level Data"), SHA-256 423d1c6f8ef285a0fec63526768245396ec6fca0c9a086f21f709cc0ac89d1b7. Sheets `FY27_FMRs` (4,764 rows) and `Field_Descriptions`. 2,606 rent areas. `fips` is ten digits: state, county, county subdivision, with 99999 for a whole county. Rents are whole dollars, between 450 and 5,748, and never fall as bedrooms rise. Every row of an area carries the same name and rents. No name is used by two area codes. 36 areas cross a state line.
- Rows below county level appear only in CT, ME, MA, NH, RI and VT, and those states have no whole-county rows.
- Compared with Census TIGER/Line 2025 counties (3,235): the file has three codes the Census data lacks: 29056 (the Sullivan city part of Crawford County, MO, placed in the St. Louis area), 60999 (American Samoa) and 69999 (Northern Mariana Islands). The Census data has the territories' districts and municipalities instead.
- `FY2027_FMR_Schedule.pdf`, SHA-256 fc10e5c5d598e4bec2176795dc88c85271c61548b526a617306c84d42de7b68e. All 29 Utah counties were read from it and agree with the workbook. Those figures are typed into the test from the PDF. Only Utah was compared.
- `Reevaluation-Requests-FY27-FMRs.pdf`, SHA-256 0e1c974df9388d7273be2de3679adb855db3ed1c3e9954babd4dfdc174220062, stated as of October 1, 2026. Lists areas where FY 2026 rents remain in effect. Each was matched to its code in the workbook. Two are named differently in the PDF than in the workbook: "Oxnard-Thousand Oaks-Ventura, CA HUD Metro FMR Area" (workbook: MSA) and "San Luis Obispo-Paso Robles-Arroyo Grande, CA MSA" (workbook: "San Luis Obispo-Paso Robles, CA MSA"). The match was made by place, by a person. The PDF also lists ZIP Codes 03766 and 03784 in Grafton County, NH.
- From the FY 2027 notice (91 FR 56156): HUD will list by January 15, 2027 the areas that sent no data, and post revised rents in April 2027.

## When a fiscal year's rents take effect, and how many people a unit may house (read 2026-11-21)

- 24 CFR 888.115(a): Fair Market Rents are published "to be effective October 1 of each year".
- FY 2027 notice, 91 FR 56156 (2026-09-01): "Effective Date of FY 2027 FMRs: October 1, 2026, unless HUD receives a valid request for reevaluation". Neither gives a time of day or a time zone.
- FEMA IAPPG v1.1 Amended (FP 104-009-03, July 2025), p. 99: "FEMA generally provides one bedroom for every two persons in the applicant's household". The passage does not mention studios. Its endnote 116 cites HUD's Housing Quality Standards.
- 24 CFR 5.703(d)(5): a unit must have "at least one bedroom or living/sleeping room for each two persons".
- 24 CFR 982.402(b)(7): a single person may be given a "zero or one-bedroom unit". This is the voucher subsidy rule, not a FEMA rule; it shows HUD treats a studio as housing for one.
- Nothing read says which date governs a Direct Lease rent limit (listing, approval or lease signing), or whether FEMA would place two people in a studio.

## Not checked

- huduser.gov pages cannot be opened by automated requests. The files above were downloaded in a browser by hand.
- The FY 2026 rent file, which holds the rents in force in the held-back areas.
- Whether Direct Lease uses the area-wide rent or the ZIP-code Small Area rent. The Small Area file was not examined.
- Rows outside Utah were not compared with the printed schedule.
- No real MLS feed or its local lookup values has been examined.
