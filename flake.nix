{
  description = "Miku voice assistant for Station Mini";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixpkgs-unstable";
    systems.url = "github:nix-systems/default";
  };

  outputs =
    {
      self,
      nixpkgs,
      systems,
    }:
    let
      eachSystem = nixpkgs.lib.genAttrs (import systems);
    in
    {
      devShells = eachSystem (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              bun
              ffmpeg
              git
              python3
              sqlite
            ];
          };
        }
      );

      nixosModules.default =
        {
          config,
          lib,
          pkgs,
          ...
        }:
        let
          cfg = config.services.miku-assistant;
        in
        {
          options.services.miku-assistant = {
            enable = lib.mkEnableOption "Miku voice assistant for Station Mini";
            environmentFile = lib.mkOption {
              type = lib.types.nullOr lib.types.path;
              default = null;
              description = "Secret environment file (API keys, MINI_HOST, etc.).";
            };
            miniHost = lib.mkOption {
              type = lib.types.str;
              default = "station-mini.local";
              description = "Station Mini LAN hostname or IP running mini-voice.";
            };
            miniPort = lib.mkOption {
              type = lib.types.port;
              default = 7800;
            };
            dataDir = lib.mkOption {
              type = lib.types.str;
              default = "/var/lib/miku-assistant";
            };
          };

          config = lib.mkIf cfg.enable {
            systemd.services.miku-assistant = {
              description = "Miku Voice Assistant (TypeScript/Bun agent)";
              after = [ "network-online.target" ];
              wants = [ "network-online.target" ];
              wantedBy = [ "multi-user.target" ];
              environment = {
                MINI_HOST = cfg.miniHost;
                MINI_PORT = toString cfg.miniPort;
                DATA_DIR = cfg.dataDir;
              };
              serviceConfig = {
                DynamicUser = true;
                StateDirectory = "miku-assistant";
                EnvironmentFile = lib.optional (cfg.environmentFile != null) cfg.environmentFile;
                WorkingDirectory = "${self}";
                ExecStart = "${lib.getExe pkgs.bun} run src/main.ts";
                Restart = "on-failure";
                RestartSec = "3s";
                NoNewPrivileges = true;
                ProtectSystem = "strict";
                ProtectHome = true;
                PrivateTmp = true;
              };
            };
          };
        };
    };
}
