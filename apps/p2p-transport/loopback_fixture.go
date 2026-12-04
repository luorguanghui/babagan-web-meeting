//go:build babagan_loopback_fixture

package main

import "os"

const fixtureLoopback = true

func fixtureDropsSRTP() bool { return os.Getenv("BABAGAN_TEST_DROP_PREFLIGHT_SRTP") == "1" }
