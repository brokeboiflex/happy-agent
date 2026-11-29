# Mesh transfer implementation helpers

The pieces `MeshTransfersModule` composes. The first three are pure and take the platform as an
argument, so the Windows rules are tested on any machine.

```text
wire path -> transferPaths -> names legal here, collisions refused, containment
absolute path + roots + denied -> transferPolicy -> allowed, or which rule refused
file size, offset -> transferWindow -> next range to ask, bytes to write in order
asked path -> transferSource -> resolved source, listing, one range, a hash   (serving side)
destination -> transferDestination -> resolved folder, safe mkdir, .part path (writing side)
```

- `transferPaths.ts` turns a POSIX relative path into names the receiving platform can write,
  plans where every entry of a listing goes, and answers whether one resolved path is inside
  another by that platform's separators and letter case.
- `transferPolicy.ts` holds the denied locations for each platform and decides whether a
  resolved path may be read or written. This is the only place the list lives.
- `transferWindow.ts` holds the range size, the window, the arithmetic of where a partial file
  resumes, the in-order reassembly of answers, and the permits that make every transfer with one
  peer share one window.
- `transferSource.ts` resolves what a peer asked for through every link, lists it without
  following links, reads one range, and hashes as a stream, checking the file against the
  listing each time.
- `transferDestination.ts` resolves the destination folder, creates folders one level at a time
  without ever writing through a link, and names and hashes partial files.
