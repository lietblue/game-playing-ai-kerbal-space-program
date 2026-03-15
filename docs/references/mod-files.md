# Mod Layout Reference

This file records the extracted archive layout that [`hack/mod-installer`](/Users/neko/Git/moeru-ai/airi-kerbal-space-program/hack/mod-installer) currently relies on.

Current default `GameData` resolution:

- macOS: `${HOME}/Library/Application Support/Steam/steamapps/common/Kerbal Space Program/GameData`
- Linux: not implemented yet
- Windows: not implemented yet

These snapshots were taken from:

- [`mods/unzipped/DMPClient`](/Users/neko/Git/moeru-ai/airi-kerbal-space-program/mods/unzipped/DMPClient)
- [`mods/unzipped/krpc-0.5.4`](/Users/neko/Git/moeru-ai/airi-kerbal-space-program/mods/unzipped/krpc-0.5.4)
- [`mods/unzipped/krpc-mechjeb-0.7.1`](/Users/neko/Git/moeru-ai/airi-kerbal-space-program/mods/unzipped/krpc-mechjeb-0.7.1)
- [`mods/unzipped/MechJeb2-2.14.3.0`](/Users/neko/Git/moeru-ai/airi-kerbal-space-program/mods/unzipped/MechJeb2-2.14.3.0)

## Installer Mapping

- `mods/unzipped/MechJeb2-2.14.3.0/MechJeb2` -> `GameData/MechJeb2`
- `mods/unzipped/krpc-0.5.4/GameData/kRPC` -> `GameData/kRPC`
- `mods/unzipped/krpc-0.5.4/GameData/ModuleManager*.dll` -> `GameData/`
- `mods/unzipped/krpc-mechjeb-0.7.1/KRPC.MechJeb.dll` -> `GameData/kRPC/KRPC.MechJeb.dll`
- `mods/unzipped/krpc-mechjeb-0.7.1/KRPC.MechJeb.json` -> `GameData/kRPC/KRPC.MechJeb.json`
- `mods/unzipped/DMPClient/DMPClient/GameData/DarkMultiPlayer` -> `GameData/DarkMultiPlayer`

## `ls -l` Snapshots

### `mods/unzipped/DMPClient`

```text
$ ls -l mods/unzipped/DMPClient
total 0
drwxrwxr-x  3 neko  staff  96 May  7  2024 DMPClient
```

### `mods/unzipped/DMPClient/DMPClient/GameData`

```text
$ ls -l mods/unzipped/DMPClient/DMPClient/GameData
total 0
drwxrwxr-x  7 neko  staff  224 May  7  2024 DarkMultiPlayer
```

### `mods/unzipped/krpc-0.5.4`

```text
$ ls -l mods/unzipped/krpc-0.5.4
total 136
-rw-r--r--  1 neko  staff  35149 Jun 10  2024 COPYING
-rw-r--r--  1 neko  staff   7651 Jun 10  2024 COPYING.LESSER
drwxr-xr-x  4 neko  staff    128 Jun 10  2024 GameData
-rw-r--r--  1 neko  staff   1127 Jun 10  2024 LICENSE
-rw-r--r--  1 neko  staff   1733 Jun 10  2024 LICENSE.Google.Protobuf
-rw-r--r--  1 neko  staff   1359 Jun 10  2024 LICENSE.KRPC.IO.Ports.KRPC.IO.Ports
-rw-r--r--  1 neko  staff    644 Jun 10  2024 LICENSE.KRPC.SpaceCenter
-rw-r--r--  1 neko  staff    281 Jun 10  2024 README.txt
drwxr-xr-x  4 neko  staff    128 Jun 10  2024 schema
-rw-r--r--  1 neko  staff      6 Jun 10  2024 VERSION.txt
```

### `mods/unzipped/krpc-0.5.4/GameData`

```text
$ ls -l mods/unzipped/krpc-0.5.4/GameData
total 280
drwxr-xr-x  47 neko  staff    1504 Jun 10  2024 kRPC
-rw-r--r--   1 neko  staff  141824 Jun 10  2024 ModuleManager.4.2.2.dll
```

### `mods/unzipped/krpc-mechjeb-0.7.1`

```text
$ ls -l mods/unzipped/krpc-mechjeb-0.7.1
total 840
drwxr-xr-x  3 neko  staff      96 Mar 15 18:44 C-nano
drwxr-xr-x  3 neko  staff      96 Mar 15 18:44 C#
drwxr-xr-x  3 neko  staff      96 Mar 15 18:44 C++
-rw-r--r--  1 neko  staff    8004 Dec 23  2024 CHANGELOG.md
drwxr-xr-x  3 neko  staff      96 Mar 15 18:44 Java
-rw-r--r--  1 neko  staff   74752 Dec 23  2024 KRPC.MechJeb.dll
-rw-r--r--  1 neko  staff  302852 Dec 23  2024 KRPC.MechJeb.json
-rw-r--r--  1 neko  staff   35821 Sep  6  2018 LICENSE
-rw-r--r--  1 neko  staff    3255 Mar 30  2023 README.md
```

### `mods/unzipped/MechJeb2-2.14.3.0`

```text
$ ls -l mods/unzipped/MechJeb2-2.14.3.0
total 0
drwxr-xr-x  9 neko  staff  288 Mar 29  2023 MechJeb2
```

### `mods/unzipped/MechJeb2-2.14.3.0/MechJeb2`

```text
$ ls -l mods/unzipped/MechJeb2-2.14.3.0/MechJeb2
total 80
drwxr-xr-x   3 neko  staff     96 Oct 19  2019 Bundles
drwxr-xr-x  47 neko  staff   1504 Sep  7  2022 Icons
-rw-r--r--   1 neko  staff   3512 Apr  1  2022 LandingSites.cfg
-rw-r--r--   1 neko  staff  32958 Dec 13  2016 LICENSE.md
drwxr-xr-x   7 neko  staff    224 Mar  4  2023 Localization
drwxr-xr-x   5 neko  staff    160 Feb 15  2020 Parts
drwxr-xr-x   4 neko  staff    128 Mar 29  2023 Plugins
```
