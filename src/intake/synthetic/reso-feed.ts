/**
 * Made-up records in the shape of a RESO Data Dictionary feed, for tests and
 * demos. No real listing, address or person appears here.
 */
export function syntheticResoRecord(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ListingKey: `SYN-${index}`,
    StandardStatus: 'Active',
    PropertyType: 'Residential Lease',
    ListPrice: 1400 + index * 25,
    BedroomsTotal: 1 + (index % 4),
    Latitude: 35 + index * 0.001,
    Longitude: -90 - index * 0.001,
    StreetNumber: String(100 + index),
    StreetName: 'Synthetic',
    StreetSuffix: 'Street',
    UnitNumber: null,
    City: 'Exampleville',
    StateOrProvince: 'TN',
    PostalCode: '38000',
    PetsAllowed: ['Cats OK'],
    AccessibilityFeatures: [],
    ListAgentFullName: `Synthetic Agent ${index}`,
    ListAgentEmail: `agent${index}@example.invalid`,
    ListAgentPreferredPhone: null,
    ...overrides,
  };
}
