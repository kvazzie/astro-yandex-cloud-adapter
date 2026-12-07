declare module "npm-pick-manifest" {
  export default function pickManifest<Manifest extends { version: string }>(
    packument: {
      name: string;
      "dist-tags"?: Record<string, string>;
      versions: Record<string, Manifest>;
      time?: Record<string, string>;
    },
    wanted: string,
    options?: {
      defaultTag?: string;
      nodeVersion?: string;
      npmVersion?: string;
      before?: Date | string | number;
    },
  ): Manifest;
}
