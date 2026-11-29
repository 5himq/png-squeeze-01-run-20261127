# png-squeeze entry

Lossless PNG re-encoder. Reads each screenshot from the input directory and
writes the same pixels back as the smallest PNG it can: it picks the cheapest
colour type (palette, grey, grey+alpha, RGB or RGBA), chooses a filter per row,
and deflates at level 9. Pure Node.js built-ins, deterministic output.
