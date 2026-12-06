# Utah address points (sample)

A random sample of public address points, used only to measure the geocoder (see `docs/research/geocoder-accuracy-trial.md`). These are public addresses of buildings and lots. They are not listings and say nothing about who lives anywhere.

Source: Utah Address Points, Utah Geospatial Resource Center (UGRC), ArcGIS item https://www.arcgis.com/home/item.html?id=3f4f7a8efcd147febeca8bacaea67a14
Layer: https://services1.arcgis.com/99lidPhWCzftIe9K/arcgis/rest/services/UtahAddressPoints/FeatureServer/0
Licence: CC BY 4.0, read from the layer's own licence field on 2026-11-21. Anything that publishes figures drawn from this file must credit UGRC.

| File | What it is | SHA-256 |
|---|---|---|
| `utah-address-sample.json` | 3,000 points drawn at random from the layer's 1,504,364 (seed 20261121). The file records the seed, the fetch time and the date the layer was last edited (2026-11-19). | a557f1d907db1b912c762923e8ebe77196647dc66fbc08a27f2aa091a67d9021 |
| `utah-address-sample-2.json` | A second 3,000 points from the same layer (seed 20261122), drawn to test the direction rule on addresses it was not worked out on. Six of its points are also in the first file. | ed3eab8872f684d5d354dfd390e986ae5a411c659db98ef073e91644032c512d |

Both fetched on the evening of 2026-11-21, Utah time. Each file records its fetch time in UTC, which reads 2026-11-22.

## What to know about it

- UGRC describes the points as mapping grade. They are gathered from county and city address authorities, and some are wrong or out of date. The trial treats them as the truth, so a few of its "errors" are errors in this file.
- A point may sit on the building, the parcel or the entrance. The file does not always say which.
- The draw is even across points, so most of the sample is in the Wasatch Front counties, where most addresses are.

## Drawing a new sample

    npm run geocoder:sample -- --size 3000 --seed <number> --out data/ugrc/<new name>.json

The script will not overwrite a file. The layer changes over time, so the same seed drawn later can return different points. Keep old samples and record the new checksum here.
