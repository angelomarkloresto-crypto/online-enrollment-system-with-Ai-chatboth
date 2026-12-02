import { useEffect, useState } from "react";

export async function fetchSectionQrImage(imageUrl, { signal } = {}) {
  const response = await fetch(imageUrl, {
    credentials: "include",
    signal,
  });
  if (!response.ok) {
    let message = `Could not load the QR code image (HTTP ${response.status}).`;
    try {
      const data = await response.json();
      if (typeof data?.message === "string" && data.message.trim()) {
        message = data.message;
      }
    } catch {
      // Keep the HTTP status message for non-JSON responses.
    }
    throw new Error(message);
  }

  const contentType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (!contentType?.startsWith("image/")) {
    throw new Error("The QR code endpoint did not return an image.");
  }
  const image = await response.blob();
  if (image.size < 1) {
    throw new Error("The QR code image is empty.");
  }
  return image;
}

export function useSectionQrImage(imageUrl, refreshKey = "") {
  const requestKey = imageUrl ? `${imageUrl}\u0000${refreshKey}` : "";
  const [imageState, setImageState] = useState({
    requestKey: "",
    src: "",
    loading: false,
    error: "",
  });

  useEffect(() => {
    if (!requestKey) {
      setImageState({ requestKey: "", src: "", loading: false, error: "" });
      return undefined;
    }

    const controller = new AbortController();
    let objectUrl = "";
    setImageState({ requestKey, src: "", loading: true, error: "" });

    fetchSectionQrImage(imageUrl, { signal: controller.signal })
      .then((image) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(image);
        setImageState({ requestKey, src: objectUrl, loading: false, error: "" });
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setImageState({
          requestKey,
          src: "",
          loading: false,
          error: cause instanceof Error ? cause.message : "Could not load the QR code image.",
        });
      });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [imageUrl, requestKey]);

  function handleImageError() {
    setImageState((current) => current.requestKey === requestKey
      ? {
          ...current,
          src: "",
          loading: false,
          error: "The QR code image could not be displayed. Please reload and try again.",
        }
      : current);
  }

  const isCurrentRequest = imageState.requestKey === requestKey;
  return {
    src: isCurrentRequest ? imageState.src : "",
    loading: Boolean(requestKey) && (!isCurrentRequest || imageState.loading),
    error: isCurrentRequest ? imageState.error : "",
    handleImageError,
  };
}
