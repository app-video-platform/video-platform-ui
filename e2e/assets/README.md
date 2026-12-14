# Browser regression assets

`synthetic-course-video.mp4` is three black frames at 32 × 32 pixels. It has
no audio or source media. `CONTENT-013` selects it through the Course editor
to verify the metadata boundary. The suite uses the bundled bytes and does
not require FFmpeg at runtime.

To recreate the fixture:

```sh
ffmpeg -f lavfi -i color=c=black:s=32x32:d=0.12:r=25 -c:v libx264 \
  -pix_fmt yuv420p -an -movflags +faststart -map_metadata -1 \
  e2e/assets/synthetic-course-video.mp4
```
