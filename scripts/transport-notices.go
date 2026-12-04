// Generate notices from the module metadata embedded in the shipped Go executables.
package main

import (
	"bytes"
	"debug/buildinfo"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

func notices(goTool, output string, binaries []string) error {
	linked := map[string]string{}
	for _, binary := range binaries {
		info, err := buildinfo.ReadFile(binary)
		if err != nil {
			return err
		}
		for _, dep := range info.Deps {
			linked[dep.Path] = dep.Version
		}
	}
	root, err := exec.Command(goTool, "env", "GOROOT").Output()
	if err != nil {
		return err
	}
	license, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(root)), "LICENSE"))
	if err != nil {
		return err
	}
	var text bytes.Buffer
	fmt.Fprintln(&text, "Go runtime and standard library")
	text.Write(license)
	paths := make([]string, 0, len(linked))
	for path := range linked {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		data, err := exec.Command(goTool, "list", "-m", "-json", path).Output()
		if err != nil {
			return fmt.Errorf("find source for %s: %w", path, err)
		}
		var module struct{ Dir, Version string }
		if err := json.Unmarshal(data, &module); err != nil {
			return err
		}
		if module.Version != linked[path] || module.Dir == "" {
			return fmt.Errorf("module source differs from shipped binary: %s %s", path, linked[path])
		}
		fmt.Fprintf(&text, "\n\n%s %s\n", path, module.Version)
		entries, err := os.ReadDir(module.Dir)
		if err != nil {
			return err
		}
		found := false
		for _, entry := range entries {
			name := strings.ToUpper(entry.Name())
			if entry.IsDir() || !(strings.HasPrefix(name, "LICENSE") || strings.HasPrefix(name, "COPYING") ||
				strings.HasPrefix(name, "NOTICE") || name == "PATENTS") {
				continue
			}
			content, err := os.ReadFile(filepath.Join(module.Dir, entry.Name()))
			if err != nil {
				return err
			}
			fmt.Fprintf(&text, "\n%s\n", entry.Name())
			text.Write(content)
			found = true
		}
		if !found {
			return fmt.Errorf("missing notices for linked module %s", path)
		}
	}
	if err := os.MkdirAll(filepath.Dir(output), 0755); err != nil {
		return err
	}
	return os.WriteFile(output, text.Bytes(), 0644)
}

func main() {
	if len(os.Args) < 4 {
		fmt.Fprintln(os.Stderr, "usage: transport-notices GO OUTPUT WORKER [WORKER ...]")
		os.Exit(2)
	}
	if err := notices(os.Args[1], os.Args[2], os.Args[3:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
