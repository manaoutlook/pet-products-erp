import { useRef, useState, type ChangeEvent } from "react";
import { ImagePlus, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { ProductImageUploadError, uploadImageFile } from "@/utils/product-image-upload";

/**
 * Where category pictures, brand pictures and supplier logos are stored.
 * See `POST /api/master-data/images` in server/routes.ts.
 */
export const MASTER_DATA_IMAGE_ENDPOINT = "/api/master-data/images";

interface MasterDataImageFieldProps {
  /** Stored picture URL (`/uploads/master-data/...` or an external http(s) URL). */
  value: string | null | undefined;
  /** Called with the uploaded URL, or `null` when the picture is removed. */
  onChange: (url: string | null) => void;
  /** Field heading, e.g. "Category Picture". */
  label: string;
  /** One line under the heading explaining what the picture is used for. */
  description?: string;
  /**
   * `square` (default) for category/brand pictures, `logo` for supplier logos -
   * a logo is usually wider than tall, so it is shown whole instead of cropped.
   */
  variant?: "square" | "logo";
  disabled?: boolean;
}

/**
 * Optional single-picture picker for the master data forms (Categories, Brands,
 * Suppliers).
 *
 * The file is compressed and uploaded as soon as it is picked (see
 * utils/product-image-upload), so the form only ever holds the short URL the server
 * returned - the same rule as the product form. The picture can be replaced or
 * removed, and leaving it empty keeps the record without one.
 */
export function MasterDataImageField({
  value,
  onChange,
  label,
  description,
  variant = "square",
  disabled = false,
}: MasterDataImageFieldProps) {
  const { toast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);

  const isBusy = disabled || isUploading;
  const previewClass =
    variant === "logo"
      ? "h-24 w-40 rounded-md border bg-muted object-contain p-1"
      : "h-24 w-24 rounded-md border bg-muted object-cover";
  const placeholderClass =
    variant === "logo"
      ? "flex h-24 w-40 items-center justify-center rounded-md border border-dashed bg-muted/40 text-muted-foreground"
      : "flex h-24 w-24 items-center justify-center rounded-md border border-dashed bg-muted/40 text-muted-foreground";

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset so picking the same file again still fires onChange.
    event.target.value = "";
    if (!file) return;

    setIsUploading(true);
    try {
      const url = await uploadImageFile(file, MASTER_DATA_IMAGE_ENDPOINT);
      onChange(url);
    } catch (error) {
      toast({
        title: "Picture not uploaded",
        description:
          error instanceof ProductImageUploadError
            ? error.message
            : "The picture could not be uploaded.",
        variant: "destructive",
      });
    } finally {
      setIsUploading(false);
    }
  };

  return (
    <div>
      <label className="text-sm font-medium leading-none">{label}</label>
      {description && <p className="mt-1 text-xs text-muted-foreground">{description}</p>}

      <div className="mt-2 flex items-center gap-3">
        {value ? (
          <img src={value} alt={label} className={previewClass} />
        ) : (
          <div className={placeholderClass}>
            <ImagePlus className="h-6 w-6" />
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <input
            ref={inputRef}
            type="file"
            accept="image/*"
            className="hidden"
            aria-label={label}
            onChange={handleFile}
            disabled={isBusy}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isBusy}
            onClick={() => inputRef.current?.click()}
          >
            {isUploading ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <ImagePlus className="mr-2 h-4 w-4" />
            )}
            {value ? "Replace" : "Upload"}
          </Button>
          {value && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isBusy}
              onClick={() => onChange(null)}
            >
              <X className="mr-2 h-4 w-4" />
              Remove
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export default MasterDataImageField;
