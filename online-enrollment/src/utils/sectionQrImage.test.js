import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fetchSectionQrImage } from "./sectionQrImage.js";

test("fetches a QR image with session credentials", async () => {
  const originalFetch = globalThis.fetch;
  let requestOptions;
  const image = new Blob(["png-data"], { type: "image/png" });
  globalThis.fetch = async (_url, options) => {
    requestOptions = options;
    return new Response(image, {
      status: 200,
      headers: { "Content-Type": "image/png" },
    });
  };

  try {
    const result = await fetchSectionQrImage("/staff/get_section_qr.php?image=1");
    assert.equal(requestOptions.credentials, "include");
    assert.equal(result.type, "image/png");
    assert.equal(result.size, image.size);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses a useful backend message when image retrieval is unauthorized", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({ success: false, message: "Active staff login is required." }),
    {
      status: 401,
      headers: { "Content-Type": "application/json" },
    },
  );

  try {
    await assert.rejects(
      fetchSectionQrImage("/staff/get_section_qr.php?image=1"),
      { message: "Active staff login is required." },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects a successful non-image response", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"success":true}', {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

  try {
    await assert.rejects(
      fetchSectionQrImage("/student/get_section_qr.php?image=1"),
      { message: "The QR code endpoint did not return an image." },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("staff and student QR displays use authenticated image state instead of Storage paths", async () => {
  const componentUrls = [
    new URL("../pages/staff/SectionQrManager.jsx", import.meta.url),
    new URL("../pages/student/StudentTimetable.jsx", import.meta.url),
    new URL("../pages/student/DonationPage.jsx", import.meta.url),
  ];
  const components = await Promise.all(componentUrls.map((url) => readFile(url, "utf8")));

  for (const [index, component] of components.entries()) {
    assert.match(component, /useSectionQrImage/);
    assert.match(component, /onError=\{qrImage\.handleImageError\}/);
    assert.match(component, /get_section_qr\.php\?[^"`]*image=1/);
    assert.doesNotMatch(component, /\/uploads\/\$\{/);
    if (index === 0) {
      assert.match(component, /get_section_qr\.php\?section_id=/);
    } else {
      assert.match(component, /STUDENT_BASE|API_BASE/);
    }
  }
});
