//go:build !windows

package main

import "errors"

func bindOutgoingInterface(_ uintptr, _ bool, _ uint32) error {
	return errors.New("Windows interface index on another platform")
}
